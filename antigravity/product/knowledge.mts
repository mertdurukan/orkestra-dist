// Knowledge records (ADR-0484): a project folder's index of what earlier chats found, so a new chat reuses
// a finding instead of redoing it and pays only a cheap freshness check.
// The index is one JSON line per record in `knowledge-index.jsonl` at the project folder's root (the file
// marks the folder as indexed): path, type, topics, a one-line and a paragraph summary, environment, the
// sources' fingerprints (md5 of a file, git commit for tracked code, schema hash for a database) and the
// records and ledger decisions (K-n, ADR-0448) it depends on. Decisions stay in the ledger, open work and
// reads in the work state document (ADR-0473); a record only points at them.
// Writers: `orkestra knowledge scan` (documents not yet indexed, deterministic summaries marked `auto`),
// `orkestra knowledge add` (the model's record), and the hook (a pending fingerprint after the first write).
// Readers: `knowledge fresh` (fresh or stale per record, staleness flows along depends_on, no model call),
// `knowledge find` (records of the asked topics plus one hop of dependencies) and the hook's write gate.
// Every find and every read of an indexed file is logged, to measure which topics are opened together.
import {appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {basename, dirname, extname, isAbsolute, join, relative, resolve} from 'node:path';
import {redact} from './state.mts';
import {checkout, projectMemory} from './memory.mts';
import {workFolder} from './work-state.mts';
import {realPath, renameWithRetry} from './fsutil.mts';

export const INDEX = 'knowledge-index.jsonl';
export const TYPES = ['decision', 'finding', 'document', 'script'] as const;
export const ENVS = ['test', 'prod', 'none'] as const;
export const ENFORCE = ['warn', 'block', 'off'] as const;
export const LINE_CHARS = 200, SUMMARY_CHARS = 700, FIND_HOPS = 1;
export const DOCUMENTS = ['.md', '.markdown', '.html', '.htm', '.rst', '.adoc', '.xlsx', '.pptx', '.docx', '.pdf'];
export const SCRIPTS = ['.py', '.sql', '.mts', '.ts', '.mjs', '.js', '.ps1', '.sh'];
const SKIP_DIRS = /^(?:\..*|__pycache__|node_modules|venv|\.venv)$/;

type Type = typeof TYPES[number];
export type Source = {path: string; md5: string | null} | {path: string; repo: string; commit: string} | {db: string; schema: string; at: string};
export type Record = {id: string; path: string; type: Type; topics: string[]; line: string; summary: string; env: typeof ENVS[number];
  sources: Source[]; depends_on: string[]; auto?: boolean; updated: string};

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + ' […]' : text;
const slash = (path: string) => path.replaceAll('\\', '/');
// A topic matches with or without Turkish letters: "altın" and "altin" are one topic.
const fold = (text: string) => text.toLocaleLowerCase('tr').replaceAll('ı', 'i').normalize('NFKD').replace(/\p{M}/gu, '').normalize('NFKC');
const key = (path: string) => slash(resolve(path)).toLowerCase();
const inside = (parent: string, child: string) => { const path = relative(parent, child); return !path.startsWith('..') && !isAbsolute(path); };
const within = (parent: string, child: string) => inside(parent, child) || inside(realPath(parent), realPath(child));   // through a symlink (ADR-0507)
const num = (id: string) => Number(id.replace(/^R-/, ''));
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
export const indexed = (path: string) => [...DOCUMENTS, ...SCRIPTS].includes(extname(path).toLowerCase());

// ---- index file ---------------------------------------------------------------------------------
// The index that holds `path`: the nearest folder at or above it with an index file.
export function findIndex(path: string): string | null {
  let dir = resolve(path);
  if (existsSync(dir) && statSync(dir).isFile()) dir = dirname(dir);
  else if (!existsSync(dir)) dir = dirname(dir);
  for (; ; dir = dirname(dir)) {
    const file = join(dir, INDEX);
    if (existsSync(file)) return file;
    if (dirname(dir) === dir) return null;
  }
}
export function readIndex(file: string): Record[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim()).flatMap(line => {
    try { const item = JSON.parse(line); return item && typeof item.id === 'string' && typeof item.path === 'string' ? [item as Record] : []; }
    catch { return []; }
  });
}
// One line per record, ordered by id; a field order that keeps a line readable.
export function writeIndex(file: string, records: Record[]) {
  const ordered = [...records].sort((a, b) => num(a.id) - num(b.id)).map(item => JSON.stringify({id: item.id, path: item.path, type: item.type,
    topics: item.topics, line: item.line, summary: item.summary, env: item.env, sources: item.sources, depends_on: item.depends_on,
    ...(item.auto ? {auto: true} : {}), updated: item.updated}));
  mkdirSync(dirname(file), {recursive: true});
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, ordered.join('\n') + (ordered.length ? '\n' : ''), 'utf8');
  renameWithRetry(temp, file);
}
// A record's path: relative to the index folder when inside it, so the index moves with the folder.
const stored = (folder: string, path: string) => within(folder, path) ? slash(relative(folder, path)) : slash(resolve(path));
const absolute = (folder: string, path: string) => isAbsolute(path) ? resolve(path) : resolve(folder, path);
export const recordFor = (file: string, path: string) => {
  const folder = dirname(file), wanted = key(path);
  return readIndex(file).find(item => key(absolute(folder, item.path)) === wanted) ?? null;
};

// ---- fingerprints -------------------------------------------------------------------------------
export function md5(path: string): string | null {
  try { return createHash('md5').update(readFileSync(path)).digest('hex'); } catch { return null; }
}
const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'safe.directory=*', '-C', cwd, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
// A cited code path tracked by git: its repository and HEAD; anything else: the file's md5.
export function fingerprint(path: string): Source {
  const found = existsSync(path) ? checkout(dirname(resolve(path))) : null;
  if (found) {
    try {
      git(found.root, ['ls-files', '--error-unmatch', '--', resolve(path)]);
      return {path: resolve(path), repo: found.root, commit: git(found.root, ['rev-parse', 'HEAD'])};
    } catch { /* untracked or no git: md5 */ }
  }
  return {path: resolve(path), md5: md5(path)};
}
// A schema file (the `env-check --sql` result as JSON): a hash of its parsed, key-sorted content.
export function schemaHash(file: string) {
  const sort = (value: any): any => Array.isArray(value) ? value.map(sort)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(name => [name, sort(value[name])])) : value;
  return createHash('md5').update(JSON.stringify(sort(JSON.parse(readFileSync(file, 'utf8'))))).digest('hex');
}

// ---- add ----------------------------------------------------------------------------------------
export type AddOptions = {type?: string; tags?: string; line?: string; summary?: string; env?: string; depends?: string;
  sources?: string[]; db?: string; schema?: string; at?: number};
const list = (text: string | undefined) => (text ?? '').split(',').map(item => flat(item)).filter(Boolean);
// The model's record for `path` (a new one, or a fresh version of the record it replaces): the fingerprints are taken now.
export function addRecord(file: string, path: string, options: AddOptions, root?: string): Record {
  const type = options.type as Type, env = (options.env ?? 'none') as Record['env'];
  if (!TYPES.includes(type)) throw new Error('knowledge add needs --type ' + TYPES.join('|'));
  if (!ENVS.includes(env)) throw new Error('knowledge add --env ' + ENVS.join('|'));
  const topics = list(options.tags).map(fold), line = flat(options.line ?? ''), summary = flat(options.summary ?? '');
  if (!topics.length || !line || !summary) throw new Error('knowledge add needs --tags A,B --line TEXT --summary TEXT');
  const folder = dirname(file), records = readIndex(file), target = resolve(path);
  const depends = list(options.depends);
  for (const id of depends) {
    if (/^K-\d+$/.test(id)) { if (root && !ledgerEntry(root, folder, id)) throw new Error('no decision ' + id + ' in the folder\'s ledger'); continue; }
    if (!/^R-\d+$/.test(id) || !records.some(item => item.id === id)) throw new Error('no record ' + id + ' in ' + file);
  }
  if ((options.db === undefined) !== (options.schema === undefined)) throw new Error('knowledge add: --db NAME and --schema FILE go together');
  const sources: Source[] = [{path: target, md5: md5(target)}, ...(options.sources ?? []).map(item => fingerprint(resolve(folder, item)))];
  if (options.db) sources.push({db: options.db, schema: schemaHash(options.schema!), at: new Date(options.at ?? Date.now()).toISOString()});
  const old = recordFor(file, target);
  const record: Record = {id: old?.id ?? 'R-' + (Math.max(0, ...records.map(item => num(item.id))) + 1), path: stored(folder, target), type, topics,
    line: redact(clip(line, LINE_CHARS)), summary: redact(clip(summary, SUMMARY_CHARS)), env,
    sources: sources.map(item => 'path' in item ? {...item, path: stored(folder, item.path)} : item) as Source[],
    depends_on: depends, updated: day(options.at ?? Date.now())};
  writeIndex(file, [...records.filter(item => item.id !== record.id), record]);
  return record;
}
// The hook, after a write: a record added before its file existed takes the file's md5 now.
export function settlePending(path: string) {
  const file = findIndex(path);
  if (!file) return null;
  const records = readIndex(file), folder = dirname(file), wanted = key(path);
  let changed = false;
  for (const item of records) for (const source of item.sources)
    if ('md5' in source && source.md5 === null && key(absolute(folder, source.path)) === wanted && existsSync(path)) { source.md5 = md5(path); changed = true; }
  if (changed) writeIndex(file, records);
  return changed ? file : null;
}

// ---- scan ---------------------------------------------------------------------------------------
// Deterministic summaries of a file not yet indexed: the folder README's table row, else the file's own
// heading, docstring or leading comment; the paragraph after it. Topics: the file name's words and its subfolder.
const README_ROW = /^\|\s*\[[^\]]*\]\(([^)]+)\)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/;
function readmeRows(folder: string) {
  const rows = new Map<string, {line: string; state: string}>();
  const file = join(folder, 'README.md');
  if (!existsSync(file)) return rows;
  for (const text of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = README_ROW.exec(text);
    if (match) rows.set(key(resolve(folder, decodeURI(match[1]).replace(/#.*$/, ''))), {line: flat(match[2]), state: flat(match[3])});
  }
  return rows;
}
const STOP = new Set(['ve', 'ile', 'icin', 'için', 'the', 'and', 'of', 'v2', 'v3', 'r2', 'r3', 'tur', 'md', 'py', 'sql']);
export function topicsOf(folder: string, path: string) {
  const rel = relative(folder, path).split(/[\\/]/);
  const words = basename(path, extname(path)).replace(/_?\d{8}(?:_\d{4})?/g, '').split(/[_\-\s.]+/);
  const sub = rel.length > 1 ? [rel[0].replace(/_?\d{8}/g, '')] : [];
  return [...new Set([...sub, ...words].map(word => fold(word)).filter(word => word.length >= 2 && !/^\d+$/.test(word) && !STOP.has(word)))];
}
function headOf(path: string): {line: string; summary: string} {
  const ext = extname(path).toLowerCase();
  if (!['.md', '.markdown', '.rst', '.adoc', '.html', '.htm', ...SCRIPTS].includes(ext)) return {line: '', summary: ''};
  let text = '';
  try { text = readFileSync(path, 'utf8').slice(0, 20000); } catch { return {line: '', summary: ''}; }
  if (ext === '.html' || ext === '.htm') {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1] ?? /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(text)?.[1] ?? '';
    const para = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(text)?.[1] ?? '';
    const strip = (html: string) => flat(html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&'));
    return {line: strip(title), summary: strip(para)};
  }
  if (ext === '.py') {
    const doc = /^(?:#[^\n]*\n|\s*\n)*(?:[rRuU]?)("""|''')([\s\S]*?)\1/.exec(text)?.[2];
    const comments = /^(?:\s*#[^\n]*\n?)+/.exec(text)?.[0].split('\n').map(line => line.replace(/^\s*#!?.*python.*$|^\s*#\s?/, '')).join('\n');
    const body = (doc ?? comments ?? '').trim();
    return {line: flat(body.split(/\n\s*\n|\n/)[0] ?? ''), summary: flat(body.split(/\n\s*\n/).slice(0, 2).join(' '))};
  }
  if (SCRIPTS.includes(ext)) {
    const marker = ext === '.sql' ? '--' : ext === '.ps1' || ext === '.sh' ? '#' : '//';
    const lines = text.split(/\r?\n/), head: string[] = [];
    for (const line of lines) { const t = line.trim(); if (t.startsWith(marker)) head.push(t.slice(marker.length).trim()); else if (t && !t.startsWith('#!')) break; }
    return {line: flat(head[0] ?? ''), summary: flat(head.join(' '))};
  }
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex(line => /^#\s+\S/.test(line));
  const line = at >= 0 ? lines[at].replace(/^#\s+/, '') : '';
  const rest = lines.slice(at + 1), paras: string[] = [];
  let current: string[] = [];
  for (const text of rest) {
    if (/^#{1,6}\s/.test(text) || /^\s*$/.test(text)) { if (current.length) { paras.push(current.join(' ')); current = []; } if (paras.length >= 2) break; continue; }
    if (!/^\s*(?:\||```|---|<)/.test(text)) current.push(text.trim());
  }
  if (current.length) paras.push(current.join(' '));
  return {line: flat(line), summary: flat(paras.slice(0, 2).join(' '))};
}
function files(folder: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      let info;
      try { info = statSync(path); } catch { continue; }
      if (info.isDirectory()) { if (!SKIP_DIRS.test(name)) walk(path); }
      else if (indexed(path) && name !== INDEX) found.push(path);
    }
  };
  walk(folder);
  return found.sort();
}
// Creates the index when absent (marking the folder as indexed) and adds every document or script not yet in it.
export function scan(folder: string, at = Date.now()) {
  const file = join(resolve(folder), INDEX), records = readIndex(file);
  const known = new Set(records.map(item => key(absolute(folder, item.path))));
  const rows = readmeRows(folder);
  let next = Math.max(0, ...records.map(item => num(item.id)));
  const added: Record[] = [];
  for (const path of files(resolve(folder))) {
    if (known.has(key(path))) continue;
    const row = rows.get(key(path)), head = headOf(path);
    const line = row?.line || head.line || basename(path);
    const summary = [head.summary, row?.state ? 'Durum: ' + row.state : ''].filter(Boolean).join(' ') || line;
    added.push({id: 'R-' + (++next), path: stored(folder, path), type: SCRIPTS.includes(extname(path).toLowerCase()) ? 'script' : 'document',
      topics: topicsOf(folder, path), line: redact(clip(line, LINE_CHARS)), summary: redact(clip(summary, SUMMARY_CHARS)), env: 'none',
      sources: [{path: stored(folder, path), md5: md5(path)}], depends_on: [], auto: true, updated: day(at)});
  }
  if (added.length || !existsSync(file)) writeIndex(file, [...records, ...added]);
  return {file, added: added.length, total: records.length + added.length};
}

// ---- freshness ----------------------------------------------------------------------------------
// The ledger entry `K-n` of the folder's work (ADR-0448): its first line, or null.
export function ledgerEntry(root: string, folder: string, id: string) {
  let ledger = workFolder(root, folder).ledger;
  // A ledger that came from another machine keeps the name its folder had there.
  if (!existsSync(ledger)) ledger = projectMemory(root, folder);
  if (!existsSync(ledger)) return null;
  return new RegExp('^(?:## )?' + id + ' · .*$', 'm').exec(readFileSync(ledger, 'utf8'))?.[0] ?? null;
}
export type Status = {id: string; path: string; status: 'fresh' | 'stale'; reasons: string[]};
// Fresh or stale per record, without a model: every source's fingerprint against now, every K-n against the
// ledger, then staleness along depends_on (a record whose dependency is stale is stale). A database source is
// compared only when a schema file is given; otherwise it is noted unchecked and does not make the record stale.
export function freshness(file: string, options: {root?: string; schema?: string} = {}): Status[] {
  const folder = dirname(file), records = readIndex(file);
  const now = options.schema ? schemaHash(options.schema) : null;
  const changed = new Map<string, Set<string> | null>();
  const changedIn = (repo: string, commit: string) => {
    const cacheKey = key(repo) + '@' + commit;
    if (!changed.has(cacheKey)) {
      try { changed.set(cacheKey, new Set(git(repo, ['diff', '--name-only', commit, '--']).split('\n').filter(Boolean).map(path => key(join(repo, path))))); }
      catch { changed.set(cacheKey, null); }
    }
    return changed.get(cacheKey)!;
  };
  const own = new Map<string, string[]>();
  for (const item of records) {
    const reasons: string[] = [];
    for (const source of item.sources ?? []) {
      if ('db' in source) {
        if (now === null) reasons.push('db ' + source.db + ' unchecked (no --schema)');
        else if (now !== source.schema) reasons.push('db ' + source.db + ' schema changed since ' + source.at.slice(0, 10));
        continue;
      }
      const path = absolute(folder, source.path);
      if ('md5' in source && source.md5 === null) { reasons.push('pending fingerprint ' + source.path); continue; }
      if (!existsSync(path)) { reasons.push('missing ' + source.path); continue; }
      if ('commit' in source) {
        const set = changedIn(source.repo, source.commit);
        if (set === null) reasons.push('commit ' + source.commit.slice(0, 8) + ' not found in ' + source.repo);
        else if (set.has(key(path))) reasons.push('changed since ' + source.commit.slice(0, 8) + ': ' + source.path);
      } else if (md5(path) !== source.md5) reasons.push('changed: ' + source.path);
    }
    for (const id of item.depends_on ?? []) if (/^K-\d+$/.test(id)) {
      const entry = options.root ? ledgerEntry(options.root, folder, id) : null;
      if (options.root && !entry) reasons.push(id + ' not in the ledger');
      else if (entry && / · geçersiz \((K-\d+)\)/.test(entry)) reasons.push(id + ' replaced by ' + / · geçersiz \((K-\d+)\)/.exec(entry)![1]);
    }
    own.set(item.id, reasons);
  }
  const byId = new Map(records.map(item => [item.id, item]));
  const memo = new Map<string, string[]>();
  const resolveId = (id: string, path: Set<string>): string[] => {
    if (memo.has(id)) return memo.get(id)!;
    const reasons = [...(own.get(id) ?? [])].filter(reason => !reason.endsWith('unchecked (no --schema)'));
    for (const dep of byId.get(id)?.depends_on ?? []) {
      if (!dep.startsWith('R-') || path.has(dep)) continue;
      if (!byId.has(dep)) { reasons.push('depends on missing ' + dep); continue; }
      if (resolveId(dep, new Set([...path, id])).length) reasons.push('depends on stale ' + dep);
    }
    memo.set(id, reasons);
    return reasons;
  };
  return records.map(item => {
    const reasons = resolveId(item.id, new Set());
    const notes = (own.get(item.id) ?? []).filter(reason => reason.endsWith('unchecked (no --schema)'));
    return {id: item.id, path: item.path, status: reasons.length ? 'stale' : 'fresh', reasons: [...reasons, ...notes]};
  });
}

// ---- find and the read log ----------------------------------------------------------------------
export const readLog = (root: string) => join(root, 'state', 'memory', 'knowledge-reads.jsonl');
function log(root: string, entry: object) {
  try { mkdirSync(dirname(readLog(root)), {recursive: true}); appendFileSync(readLog(root), JSON.stringify(entry) + '\n'); }
  catch (error) { console.error('orkestra knowledge log: ' + (error instanceof Error ? error.message : String(error))); }
}
// The records of the asked topics (a topic matches a record's topic or its prefix) with their summaries and
// status, plus `hops` of dependencies as one-line pointers. The query is logged.
export function find(root: string, file: string, asked: string[], options: {hops?: number; session?: string; at?: number} = {}) {
  const topics = asked.map(fold).filter(Boolean);
  if (!topics.length) throw new Error('knowledge find needs TOPIC[,TOPIC...]');
  const records = readIndex(file), byId = new Map(records.map(item => [item.id, item]));
  const status = new Map(freshness(file, {root}).map(item => [item.id, item]));
  const hit = records.filter(item => item.topics.some(topic => topics.some(wanted => topic === wanted || topic.startsWith(wanted))));
  const chosen = new Set(hit.map(item => item.id));
  let frontier = [...chosen];
  const deps: string[] = [];
  for (let hop = 0; hop < (options.hops ?? FIND_HOPS); hop++) {
    const next: string[] = [];
    for (const id of frontier) for (const dep of byId.get(id)?.depends_on ?? [])
      if (!chosen.has(dep) && !deps.includes(dep)) { deps.push(dep); if (byId.has(dep)) next.push(dep); }
    for (const id of next) chosen.add(id);
    frontier = next;
  }
  const decisions = deps.filter(id => id.startsWith('K-'));
  log(root, {at: new Date(options.at ?? Date.now()).toISOString(), kind: 'find', session: options.session, index: file, asked: topics,
    topics: [...new Set(hit.flatMap(item => item.topics))], ids: hit.map(item => item.id), deps});
  const state = (id: string) => { const item = status.get(id); return item ? item.status + (item.reasons.length ? ' (' + item.reasons.join('; ') + ')' : '') : 'unknown'; };
  return {index: file, records: hit.map(item => ({id: item.id, path: item.path, type: item.type, env: item.env, status: state(item.id),
      line: item.line, summary: item.summary, depends_on: item.depends_on})),
    dependencies: deps.filter(id => byId.has(id)).map(id => ({id, path: byId.get(id)!.path, status: state(id), line: byId.get(id)!.line})),
    decisions: decisions.map(id => ({id, entry: ledgerEntry(root, dirname(file), id)}))};
}
// The hook, after a Read: an indexed file that was opened, with its record's topics.
export function noteKnowledgeRead(root: string, path: string, session: string | undefined, at = Date.now()) {
  const file = findIndex(path);
  if (!file || basename(path) === INDEX) return null;
  const record = recordFor(file, path);
  if (!record) return null;
  log(root, {at: new Date(at).toISOString(), kind: 'read', session, index: file, id: record.id, topics: record.topics});
  return record.id;
}
// Topic pairs opened together in one session (reads and finds), most frequent first: the measure for topic
// boundaries and the one-hop default.
export function pairs(root: string, top = 20) {
  if (!existsSync(readLog(root))) return {sessions: 0, pairs: []};
  const sessions = new Map<string, Set<string>>();
  for (const line of readFileSync(readLog(root), 'utf8').split('\n')) {
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry?.session || !Array.isArray(entry.topics)) continue;
    const set = sessions.get(entry.session) ?? new Set<string>();
    for (const topic of entry.topics) set.add(topic);
    sessions.set(entry.session, set);
  }
  const counts = new Map<string, number>();
  for (const set of sessions.values()) {
    const topics = [...set].sort();
    for (let i = 0; i < topics.length; i++) for (let j = i + 1; j < topics.length; j++) {
      const pair = topics[i] + ' + ' + topics[j];
      counts.set(pair, (counts.get(pair) ?? 0) + 1);
    }
  }
  return {sessions: sessions.size, pairs: [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top).map(([pair, count]) => ({pair, count}))};
}

// ---- write gate ---------------------------------------------------------------------------------
export const enforcement = (policy: {knowledge?: {enforce?: string}} | undefined) => (policy?.knowledge?.enforce ?? 'warn') as typeof ENFORCE[number];
// A new document or script in an indexed folder that has no record yet: its index file; null when the write needs none.
export function missingRecord(path: string): {index: string} | null {
  const target = resolve(path);
  if (!indexed(target) || existsSync(target)) return null;
  const file = findIndex(target);
  if (!file || relative(dirname(file), target).split(/[\\/]/).some(part => SKIP_DIRS.test(part))) return null;
  if (recordFor(file, target)) return null;
  return {index: file};
}

// ---- command ------------------------------------------------------------------------------------
// `orkestra knowledge scan [FOLDER] | add PATH … | fresh [FOLDER] [--schema FILE] | find TOPIC[,TOPIC] [--folder F] [--hops N] | pairs`.
export function knowledgeCommand(root: string, cwd: string, action: string | undefined, target: string | undefined,
  options: AddOptions & {folder?: string; hops?: string; session?: string}) {
  const indexOf = (place: string) => {
    const file = findIndex(resolve(cwd, place));
    if (!file) throw new Error('no ' + INDEX + ' at or above ' + resolve(cwd, place) + '; create one with `orkestra knowledge scan FOLDER`');
    return file;
  };
  if (action === 'scan') {
    const folder = resolve(cwd, target ?? '.');
    if (!(existsSync(folder) && statSync(folder).isDirectory())) throw new Error('no folder ' + folder);
    return scan(folder);
  }
  if (action === 'add') {
    if (!target) throw new Error('knowledge add PATH --type T --tags A,B --line TEXT --summary TEXT');
    const path = resolve(cwd, target), file = indexOf(path);
    return {index: file, record: addRecord(file, path, options, root)};
  }
  if (action === 'fresh') {
    const file = indexOf(target ?? '.');
    const records = freshness(file, {root, schema: options.schema ? resolve(cwd, options.schema) : undefined});
    const stale = records.filter(item => item.status === 'stale');
    return {index: file, fresh: records.length - stale.length, stale: stale.length, records};
  }
  if (action === 'find') {
    const hops = options.hops === undefined ? FIND_HOPS : Number(options.hops);
    if (!Number.isInteger(hops) || hops < 0) throw new Error('knowledge find --hops N: N is 0 or more');
    return find(root, indexOf(options.folder ?? '.'), list(target), {hops, session: options.session});
  }
  if (action === 'pairs') return pairs(root);
  throw new Error('knowledge scan [FOLDER] | add PATH … | fresh [FOLDER] | find TOPIC[,TOPIC] | pairs');
}
