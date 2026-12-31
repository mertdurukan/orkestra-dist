// Decision ledger (ADR-0447, ADR-0448): the decisions taken in a topic's chats, kept for its later chats.
// A topic is a folder: a git repository (its worktrees share one ledger), a folder outside git, or a
// topic folder inside a repository named with `--topic` (a design that is not a code project).
// Two writers. The hook records a `Senden:` / `Your part:` block with lettered options (rare since ADR-0450: choices are the model's)
// and the user's next prompt, both verbatim (no model call, the choice is not interpreted). The model
// records a free-text decision or one that replaces an earlier one with `orkestra decision add`: its
// words, its reason, the replaced entry, which is then marked and no longer recalled.
// Every entry has an id (`K-n`) and a date. The hook's entry is a `## K-n` section naming its chat and
// `birebir`; the model's entry is one line, `K-n · date · decision · Gerekçe: … · Yerine geçer: K-m`, with
// no source label (ADR-0460). A replaced entry carries `geçersiz (K-n)` after its date. One Markdown file
// per topic under the root's state folder; the user can read, edit or delete it.
// Recall: a chat's first prompt gets an index of the live entries, one line each, newest first, within a budget (ADR-0501).
// Personal preferences (`--user`) are one ledger every chat on this computer reads. Claude Code's own memory is
// off (ADR-0501): its files move into these ledgers, so a decision has one writable home.
import {appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, relative, resolve, isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {digest, redact, transaction, writeText} from './state.mts';
import {ASKED_CHARS} from './handoff.mts';
import {renameWithRetry} from './fsutil.mts';
import {originUrl, slugOf} from './config-sync.mts';
import {stems} from './topics.mts';

export const ANSWER_CHARS = 600, DECISION_CHARS = 600, INDEX_CHARS = 4500, INDEX_LINE = 120;
const OPTION = /\*\*[A-Z]\)\*\*/;
const HEADER = /^.*\*\*(?:Senden|Your part):\*\*/m;
const ENTRY = /\n(?=## |K-\d+ · )/;
const ID = /^(?:## )?K-(\d+) · /gm;
const FOLDER = /^Klasör: (.+)$/m;
const REPLACED = / · geçersiz \(K-\d+\)/;
// An entry an older hook recorded from a successor's handoff prompt (K-27): no decision, never recalled.
const HANDED = /\*\*Cevap:\*\* (?:[^\n]*\bsent a message: )?Devir anahtarı: [0-9a-f]{16}/;
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + ' […]' : text;
const key = (path: string) => path.toLowerCase().replaceAll('\\', '/');
const slug = (name: string) => name.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40) || 'konu';

// The nearest checkout holding `start` and its shared git folder: a `.git` folder is its own; a worktree's
// `.git` file points at `<repo>/.git/worktrees/<name>`, whose `commondir` names the shared folder.
// `common` is the real path: git writes a worktree's gitdir so, while a workspace may be reached through a
// symlink (macOS /var is /private/var); one repository keeps one identity either way. `spelled` is the
// shared folder as written before ADR-0507, which named the ledgers until then (repositoryLedger).
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
export function checkout(start: string): {root: string; common: string; spelled: string} | null {
  for (let dir = start; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    try {
      if (statSync(dot).isDirectory()) return {root: dir, common: real(resolve(dot)), spelled: resolve(dot)};
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'))?.[1];
      if (!gitdir) return null;
      const own = resolve(dir, gitdir);
      let common = own;
      try { common = resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim()); } catch { /* no commondir: a plain gitdir */ }
      return {root: dir, common: real(common), spelled: common};
    } catch { /* no .git here */ }
    if (dirname(dir) === dir) return null;
  }
}
// The repository's ledger; `common` is its shared git folder (`<repo>/.git`).
export function memoryFile(root: string, common: string) {
  return join(root, 'state', 'memory', slug(basename(dirname(common))) + '-' + digest([key(common)]).slice(0, 8) + '.md');
}
// The repository's ledger by its real shared folder. A ledger named after the folder as written (before
// ADR-0507; differs on a symlink, a Windows junction or macOS /var) moves to that name the first time.
export function repositoryLedger(root: string, found: {common: string; spelled: string}) {
  const own = memoryFile(root, found.common), old = memoryFile(root, found.spelled);
  if (old === own || existsSync(own) || !existsSync(old)) return own;
  try { renameWithRetry(old, own); return own; }
  catch (error) { console.error('orkestra memory rename: ' + old + ': ' + (error instanceof Error ? error.message : String(error))); return old; }
}
// A topic folder's own ledger (outside git, or `--topic`); its first lines name the folder.
export function topicFile(root: string, folder: string) {
  return join(root, 'state', 'memory', slug(basename(folder)) + '-' + digest(['topic', key(resolve(folder))]).slice(0, 8) + '.md');
}
// ADR-0503: a ledger travels to other machines, where its folder has another path. A repository's ledger names
// the repository (`Depo: owner/repo`, from its origin; without one `Depo klasörü: PATH`); a folder's names the
// folder (`Klasör:`), compared through this machine's path map (`config/paths.local.json`, {"FROM": "TO"}).
const REPO = /^Depo: (.+)$/m, REPO_FOLDER = /^Depo klasörü: (.+)$/m;
const heads = new Map<string, string>();
export function pathMap(root: string): [string, string][] {
  try { return Object.entries(JSON.parse(readFileSync(join(root, 'config', 'paths.local.json'), 'utf8'))).map(([from, to]) => [from, String(to)]); }
  catch { return []; }
}
export function mapped(root: string, path: string) {
  for (const [from, to] of pathMap(root)) {
    const prefix = key(from).replace(/\/+$/, ''), whole = key(path);
    if (whole === prefix || whole.startsWith(prefix + '/')) return resolve(to, '.' + path.replaceAll('\\', '/').slice(prefix.length));
  }
  return path;
}
// The ledger whose head matches, among this machine's ledgers.
function findLedger(root: string, matches: (head: string) => boolean) {
  const dir = join(root, 'state', 'memory');
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.md')); } catch { return null; }
  for (const name of names) if (matches(readFileSync(join(dir, name), 'utf8').slice(0, 1000))) return join(dir, name);
  return null;
}
function repositoryHead(found: {root: string; common: string}) {
  const url = originUrl(found.root), name = url ? slugOf(url) : null;
  return name ? 'Depo: ' + name : 'Depo klasörü: ' + dirname(found.common);
}
// A folder's ledger (outside git, or `--topic`): this machine's own, else one whose folder maps here.
export function topicLedger(root: string, folder: string) {
  const own = topicFile(root, folder);
  if (existsSync(own)) return own;
  return findLedger(root, head => { const named = FOLDER.exec(head)?.[1]; return !!named && key(mapped(root, named)) === key(resolve(folder)); }) ?? own;
}
// The ledger a chat in `cwd` writes: its repository's, outside git the folder's own.
export function projectMemory(root: string, cwd: string) {
  const found = checkout(resolve(cwd));
  if (!found) return topicLedger(root, cwd);
  const own = repositoryLedger(root, found), head = repositoryHead(found);
  if (!existsSync(own)) {
    const other = findLedger(root, text => {
      // A folder outside git on the other machine that is a clone here (vibe-cinematic, 12.12.2026) has its folder's ledger.
      const name = REPO.exec(text)?.[0], folder = REPO_FOLDER.exec(text)?.[1] ?? FOLDER.exec(text)?.[1];
      return name ? name === head : !!folder && key(mapped(root, folder)) === key(dirname(found.common));
    });
    if (other) return other;
    heads.set(own, head);
    return own;
  }
  // A ledger written before ADR-0503 gets its head the first time it is found.
  const text = readFileSync(own, 'utf8');
  if (!REPO.test(text.slice(0, 1000)) && !REPO_FOLDER.test(text.slice(0, 1000)))
    writeFileSync(own, text.replace(/^(# Karar defteri\r?\n\r?\n)?/, (title: string) => (title || '') + head + '\n\n'));
  return own;
}
// Personal preferences: one ledger for every chat on this computer.
export const userLedger = (root: string) => join(root, 'state', 'memory', 'kisisel.md');
function personal(root: string) {
  const file = userLedger(root);
  if (!existsSync(file)) { mkdirSync(dirname(file), {recursive: true}); writeFileSync(file, '# Kişisel tercihler\n\nHer projedeki sohbetlere giden tercihler (ADR-0501). Düzenlenebilir, silinebilir.\n'); }
  return file;
}
// The ledgers a chat in `cwd` reads: its own and those of topic folders inside its repository or folder.
export function ledgers(root: string, cwd: string) {
  const own = projectMemory(root, cwd), found = checkout(resolve(cwd));
  const bases = found ? [found.root, dirname(found.common)] : [resolve(cwd)];
  const dir = join(root, 'state', 'memory'), files = [own];
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.md')); } catch { return files; }
  for (const name of names) {
    const file = join(dir, name);
    if (file === own) continue;
    const named = FOLDER.exec(readFileSync(file, 'utf8').slice(0, 1000))?.[1], folder = named && mapped(root, named);
    if (folder && bases.some(base => { const path = relative(base, folder); return !path.startsWith('..') && !isAbsolute(path); })) files.push(file);
  }
  return files;
}
// The decision an answer asks for: its last `Senden:` block, when that block lists lettered options.
export function decisionBlock(answer: string | undefined) {
  const at = answer ? answer.search(HEADER) : -1;
  if (at < 0) return null;
  const last = answer!.slice(at).split(/\n(?=.*\*\*(?:Senden|Your part):\*\*)/).at(-1)!.trim();
  return OPTION.test(last) ? clip(last, ASKED_CHARS) : null;
}
// ADR-0604: one ledger write at a time on this machine. Two sessions adding at once took the same K-n, and marking a
// replaced entry wrote back a text read before the other's entry. The lock ends with its process.
export function ledgerLock<T>(root: string, write: () => T): T {
  mkdirSync(join(root, 'state'), {recursive: true});
  const db = new DatabaseSync(join(root, 'state', 'ledger-lock.sqlite3'), {timeout: 10_000});
  try { return transaction(db, write); } finally { db.close(); }
}
// Every ledger is `<root>/state/memory/<name>.md`.
const rootOf = (file: string) => dirname(dirname(dirname(file)));
function append(file: string, folder: string | undefined, body: (id: string) => string) {
  mkdirSync(dirname(file), {recursive: true});
  if (!existsSync(file)) appendFileSync(file, '# Karar defteri\n\n' + (folder ? 'Klasör: ' + resolve(folder) + '\n\n' : heads.has(file) ? heads.get(file) + '\n\n' : '')
    + 'Bu konudaki sohbetlerde alınan kararlar (ADR-0448). Düzenlenebilir, silinebilir.\n');
  const ids = [...readFileSync(file, 'utf8').matchAll(ID)].map(match => Number(match[1]));
  const id = 'K-' + (Math.max(0, ...ids) + 1);
  appendFileSync(file, body(id));
  return id;
}
const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const source = (title?: string) => title ? 'sohbet "' + title.replace(/\s+/g, ' ').slice(0, 80) + '"' : 'sohbet';
// The hook's entry: the choice block and the user's answer, verbatim.
export function recordDecision(file: string, entry: {asked: string; answer: string; title?: string; at: number; folder?: string}) {
  const answer = entry.answer.replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').trim();
  if (!answer) return null;
  const quoted = redact(entry.asked).split('\n').map(line => '> ' + line).join('\n');
  return ledgerLock(rootOf(file), () => append(file, entry.folder, id => '\n## ' + id + ' · ' + day(entry.at) + ' · ' + source(entry.title) + ', birebir\n\n'
    + quoted + '\n\n**Cevap:** ' + redact(clip(answer.replace(/\s+/g, ' '), ANSWER_CHARS)) + '\n'));
}
// A ledger's entry line with this id, if any.
function entryLine(file: string, id: string) {
  if (!/^K-\d+$/.test(id) || !existsSync(file)) return undefined;
  return new RegExp('^(?:## )?' + id + ' · .*$', 'm').exec(readFileSync(file, 'utf8'))?.[0];
}
const supersededIds = (value?: string) => [...new Set((value ?? '').split(',').map(part => part.trim()).filter(Boolean))];
// The model's entry, one line: a decision in its words with its reason; the entries it replaces are marked.
type Entry = {text: string; reason?: string; supersedes?: string; pin?: boolean; at: number; folder?: string};
export const addDecision = (file: string, entry: Entry) => ledgerLock(rootOf(file), () => writeDecision(file, entry));
function writeDecision(file: string, entry: Entry) {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('decision text required');
  // `K-2,K-4`: one entry replaces several (a review retiring a shelved design); all are checked before any write.
  const ids = supersededIds(entry.supersedes);
  const old = ids.length && existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = ids.map(sid => {
    const line = /^K-\d+$/.test(sid) ? new RegExp('^(?:## )?' + sid + ' · .*$', 'm').exec(old)?.[0] : undefined;
    if (!line) throw new Error('no entry ' + sid + ' in ' + file);
    if (REPLACED.test(line)) throw new Error(sid + ' is already replaced');
    return line;
  });
  const id = append(file, entry.folder, id => '\n' + id + ' · ' + day(entry.at) + ' · ' + (entry.pin ? '[!] ' : '') + redact(clip(text, DECISION_CHARS))
    + (entry.reason?.trim() ? ' · Gerekçe: ' + redact(clip(entry.reason.replace(/\s+/g, ' ').trim(), DECISION_CHARS)) : '')
    + (ids.length ? ' · Yerine geçer: ' + ids.join(', ') : '') + '\n');
  if (lines.length) writeText(file, lines.reduce((now, line) =>
    now.replace(line, line.replace(/^((?:## )?K-\d+ · \d{4}-\d{2}-\d{2})/, '$1 · geçersiz (' + id + ')')), readFileSync(file, 'utf8')));
  return id;
}
// `orkestra decision add TEXT [--reason R] [--supersedes K-n[,K-m]] [--topic FOLDER]`: the topic folder's
// ledger, else the ledger of the folder the command runs in.
export function decisionCommand(root: string, cwd: string, action: string | undefined, text: string | undefined,
  options: {reason?: string; supersedes?: string; topic?: string; user?: boolean; pin?: boolean}, at = Date.now()) {
  if (action !== 'add' || !text) throw new Error('decision needs add TEXT');
  if (options.user && options.topic) throw new Error('--user and --topic name different ledgers; give one');
  const entry = {text, reason: options.reason, supersedes: options.supersedes, pin: options.pin, at};
  if (options.user) { const file = personal(root); return {id: addDecision(file, entry), file}; }
  const topic = options.topic ? resolve(cwd, options.topic) : undefined;
  if (topic && !(existsSync(topic) && statSync(topic).isDirectory())) throw new Error('no folder ' + topic);
  // `--topic` naming the checkout root is the repository's own ledger.
  const own = topic && checkout(topic)?.root === topic ? undefined : topic;
  const file = own ? topicLedger(root, own) : projectMemory(root, topic ?? cwd);
  // Ids are per ledger: a replaced id that another ledger this chat reads also holds is ambiguous (K-40 marked
  // the repository's K-27 while meaning the topic's), so the model names the ledger with `--topic`.
  for (const sid of options.topic ? [] : supersededIds(options.supersedes)) {
    const holders = ledgers(root, cwd).map(path => ({path, line: entryLine(path, sid)})).filter(item => item.line);
    if (holders.some(item => item.path !== file)) {
      const base = checkout(resolve(cwd))?.root ?? resolve(cwd);
      throw new Error(sid + ' is in more than one ledger; add --topic FOLDER:\n' + holders.map(item =>
        '--topic ' + (item.path === file ? base : FOLDER.exec(readFileSync(item.path, 'utf8').slice(0, 1000))?.[1]) + ' → ' + clip(item.line!, 160)).join('\n'));
    }
  }
  const folder = own ?? (checkout(resolve(topic ?? cwd)) ? undefined : resolve(topic ?? cwd));
  return {id: addDecision(file, {...entry, folder}), file};
}

// A live entry as one index line: `K-n · decision` (the hook's entry: the user's answer).
function indexLine(entry: string, max: number) {
  const head = entry.split('\n')[0], id = /^(?:## )?(K-\d+) · /.exec(head)?.[1];
  if (!id) return null;
  const body = head.startsWith('## ') ? 'Cevap: ' + (/\*\*Cevap:\*\* (.*)/.exec(entry)?.[1] ?? '')
    : head.replace(/^K-\d+ · \d{4}-\d{2}-\d{2} · /, '').replace(/ · (?:Gerekçe|Yerine geçer): .*$/, '');
  return id + ' · ' + clip(body.replace(/\s+/g, ' ').trim(), max);
}
const liveEntries = (file: string) => existsSync(file)
  ? readFileSync(file, 'utf8').split(ENTRY).slice(1).filter(text => !REPLACED.test(text.split('\n')[0]) && !HANDED.test(text)) : [];
// A match promotes an older entry, never filters the initial index. Only sessions with an
// overflow revisit the ledgers; their state holds fingerprints, not copies of the decisions.
export function recallDecisions(root: string, cwd: string, options: {
  prompt?: string; project?: boolean; pinsOnly?: boolean; carried?: string; shown?: string[]; budget?: number;
} = {}) {
  const prompt = options.prompt ?? '', words = new Set(stems(prompt));
  const ids = new Set(prompt.toUpperCase().match(/\bK-\d+\b/g));
  const personal = userLedger(root), seen = new Set(options.shown);
  const files = [personal, ...(options.project === false ? [] : ledgers(root, cwd))];
  const groups = files.map(file => {
    const lines = liveEntries(file).reverse().flatMap(entry => {
      const pinned = /^K-\d+ · \d{4}-\d{2}-\d{2} · \[!\] /.test(entry);
      const full = indexLine(entry, DECISION_CHARS + 4);
      if (!full) return [];
      const id = full.split(' · ', 1)[0], body = full.slice(id.length + 3);
      if (options.pinsOnly && !pinned) return [];
      // A short decision can occur by chance in a handoff. Only a long, exact copy is already shown.
      if (options.carried && file !== personal && body.length >= 80 && options.carried.includes(body)) return [];
      const key = digest([file, full]).slice(0, 16);
      if (seen.has(key)) return [];
      const match = ids.has(id) || (words.size >= 2 && stems(body).filter(word => words.has(word)).length >= 2);
      const line = pinned || ids.has(id) ? full : id + ' · ' + clip(body, INDEX_LINE);
      return [{line, pinned, key, match}];
    });
    const folder = lines.length && file !== personal ? FOLDER.exec(readFileSync(file, 'utf8').slice(0, 1000))?.[1] : null;
    const head = file === personal ? `Personal preferences, every project (${file}, change with --user):`
      : `Ledger ${file}${folder ? ' (--topic ' + folder + ')' : ''}:`;
    return {head, lines, selected: [] as string[]};
  }).filter(group => group.lines.length);
  const candidates = groups.flatMap(group => group.lines.map((item, index) => ({group, item, index})));
  // Protect the newest item of each ledger as well as explicit pins. Ties rotate across ledgers.
  const rank = ({item, index}: typeof candidates[number]) => item.pinned ? 0 : index === 0 ? 1 : item.match ? 2 : 3;
  candidates.sort((a, b) => rank(a) - rank(b) || a.index - b.index);
  const budget = options.budget ?? INDEX_CHARS;
  const omitted = (n: number) => n ? `\n- ${n} more live entries: read the file` : '';
  const overflow = `Pinned decisions exceed the index. Read the ledgers in ${join(root, 'state', 'memory')} before acting.`;
  const pinSize = groups.reduce((sum, group) => {
    const pins = group.lines.filter(item => item.pinned);
    return pins.length ? sum + group.head.length + 2 + omitted(group.lines.length - pins.length).length
      + pins.reduce((n, item) => n + item.line.length + 3, 0) : sum;
  }, 0);
  const missingPin = pinSize > budget;
  let left = budget - (missingPin ? overflow.length + 2 : 0);
  for (const {group, item} of candidates) {
    if (options.shown && !item.match && !item.pinned) continue;
    const remaining = group.lines.length - group.selected.length;
    const cost = (group.selected.length ? -omitted(remaining).length : group.head.length + 2)
      + item.line.length + 3 + omitted(remaining - 1).length;
    // A short old entry must not use the gap left by a newer entry that did not fit.
    if (cost > left) { if (item.pinned || item.match) continue; break; }
    left -= cost;
    seen.add(item.key);
    group.selected.push(item.line);
  }
  const parts: string[] = missingPin ? [overflow.slice(0, budget)] : [];
  for (const {head, lines, selected} of groups) {
    const rest = lines.length - selected.length;
    if (!selected.length && (options.shown || head.length + omitted(rest).length + 2 > left)) continue;
    if (!selected.length) left -= head.length + omitted(rest).length + 2;
    parts.push(head + selected.map(line => '\n- ' + line).join('') + omitted(rest));
  }
  const text = parts.join('\n\n');
  const pending = groups.some(g => g.selected.length < g.lines.length);
  return {text: text || null, shown: pending ? [...seen].slice(-256) : undefined};
}
export function decisionIndex(root: string, cwd: string, project = true, budget = INDEX_CHARS) {
  return recallDecisions(root, cwd, {project, budget}).text;
}
// Claude Code's folder for a project: every character other than a letter or digit becomes '-'.
export const claudeProjectName = (path: string) => resolve(path).replace(/[^A-Za-z0-9]/g, '-');
// ADR-0501: Claude Code's memory files of this folder (its own, its checkout's, the main repository's) move into
// Orkestra: each becomes an entry (its description; a `user` memory in the personal ledger), the file goes to
// `<root>/state/memory/claude-hafiza/<folder>/` and the entry names it. A file is moved before its entry is
// written, so two sessions never import it twice. Returns the moved files.
export function importClaudeMemory(root: string, claudeDir: string, cwd: string, at = Date.now()) {
  const found = checkout(resolve(cwd)), moved: string[] = [];
  const names = new Set([resolve(cwd), ...(found ? [found.root, dirname(found.common)] : [])].map(claudeProjectName));
  for (const name of names) {
    const dir = join(claudeDir, 'projects', name, 'memory');
    let files: string[];
    try { files = readdirSync(dir).filter(file => file.endsWith('.md')); } catch { continue; }
    const archive = join(root, 'state', 'memory', 'claude-hafiza', name);
    mkdirSync(archive, {recursive: true});
    for (const file of files) {
      const source = join(dir, file);
      let kept = join(archive, file);
      if (existsSync(kept)) kept = join(archive, file.replace(/\.md$/, '') + '-' + at + '.md');
      try { renameSync(source, kept); } catch (error) { console.error('orkestra memory import: ' + source + ': ' + (error instanceof Error ? error.message : String(error))); continue; }
      moved.push(kept);
      if (file === 'MEMORY.md') continue;
      const head = readFileSync(kept, 'utf8').split(/^---\s*$/m)[1] ?? '';
      const field = (key: string) => new RegExp('^\\s*' + key + ':\\s*(.+)$', 'm').exec(head)?.[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1');
      const user = field('type') === 'user';
      addDecision(user ? personal(root) : projectMemory(root, cwd), {text: field('description') || field('name') || file.replace(/\.md$/, ''),
        reason: 'Claude hafızasından taşındı; ayrıntı: ' + kept, at, folder: user || found ? undefined : resolve(cwd)});
    }
    try { rmdirSync(dir); } catch { /* a file written meanwhile stays for the next session */ }
  }
  return moved;
}
// ADR-0501: Claude Code's own memory off in the user settings (`autoMemoryEnabled: false`); true when written.
export function disableAutoMemory(claudeDir: string) {
  const file = join(claudeDir, 'settings.json');
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid Claude settings: ' + file);
  if (settings.autoMemoryEnabled === false) return false;
  mkdirSync(dirname(file), {recursive: true});
  const temporary = file + '.' + process.pid + '.tmp';
  writeFileSync(temporary, JSON.stringify({...settings, autoMemoryEnabled: false}, null, 2) + '\n');
  renameWithRetry(temporary, file);
  return true;
}
