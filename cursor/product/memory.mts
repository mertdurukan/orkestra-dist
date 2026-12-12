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
// Recall: a chat's first prompt gets the live entries whose words it shares, newest first, within a budget.
import {appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, join, relative, resolve, isAbsolute} from 'node:path';
import {digest, redact} from './state.mts';
import {stems} from './topics.mts';
import {ASKED_CHARS} from './handoff.mts';

export const ANSWER_CHARS = 600, RECALL_ENTRIES = 3, RECALL_BUDGET = 2500, DECISION_CHARS = 600;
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
export function checkout(start: string): {root: string; common: string} | null {
  for (let dir = start; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    try {
      if (statSync(dot).isDirectory()) return {root: dir, common: resolve(dot)};
      const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dot, 'utf8'))?.[1];
      if (!gitdir) return null;
      const own = resolve(dir, gitdir);
      let common = own;
      try { common = resolve(own, readFileSync(join(own, 'commondir'), 'utf8').trim()); } catch { /* no commondir: a plain gitdir */ }
      return {root: dir, common};
    } catch { /* no .git here */ }
    if (dirname(dir) === dir) return null;
  }
}
// The repository's ledger; `common` is its shared git folder (`<repo>/.git`).
export function memoryFile(root: string, common: string) {
  return join(root, 'state', 'memory', slug(basename(dirname(common))) + '-' + digest([key(common)]).slice(0, 8) + '.md');
}
// A topic folder's own ledger (outside git, or `--topic`); its first lines name the folder.
export function topicFile(root: string, folder: string) {
  return join(root, 'state', 'memory', slug(basename(folder)) + '-' + digest(['topic', key(resolve(folder))]).slice(0, 8) + '.md');
}
// The ledger a chat in `cwd` writes: its repository's, outside git the folder's own.
export function projectMemory(root: string, cwd: string) {
  const found = checkout(resolve(cwd));
  return found ? memoryFile(root, found.common) : topicFile(root, cwd);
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
    const folder = FOLDER.exec(readFileSync(file, 'utf8').slice(0, 1000))?.[1];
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
function append(file: string, folder: string | undefined, body: (id: string) => string) {
  mkdirSync(dirname(file), {recursive: true});
  if (!existsSync(file)) appendFileSync(file, '# Karar defteri\n\n' + (folder ? 'Klasör: ' + resolve(folder) + '\n\n' : '')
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
  return append(file, entry.folder, id => '\n## ' + id + ' · ' + day(entry.at) + ' · ' + source(entry.title) + ', birebir\n\n'
    + quoted + '\n\n**Cevap:** ' + redact(clip(answer.replace(/\s+/g, ' '), ANSWER_CHARS)) + '\n');
}
// A ledger's entry line with this id, if any.
function entryLine(file: string, id: string) {
  if (!/^K-\d+$/.test(id) || !existsSync(file)) return undefined;
  return new RegExp('^(?:## )?' + id + ' · .*$', 'm').exec(readFileSync(file, 'utf8'))?.[0];
}
// The model's entry, one line: a decision in its words with its reason; the entry it replaces is marked.
export function addDecision(file: string, entry: {text: string; reason?: string; supersedes?: string; at: number; folder?: string}) {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('decision text required');
  let replaced: {old: string; line: string} | null = null;
  if (entry.supersedes) {
    const old = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const line = new RegExp('^(?:## )?' + entry.supersedes.replace(/[^K\d-]/g, '') + ' · .*$', 'm').exec(old)?.[0];
    if (!/^K-\d+$/.test(entry.supersedes) || !line) throw new Error('no entry ' + entry.supersedes + ' in ' + file);
    if (REPLACED.test(line)) throw new Error(entry.supersedes + ' is already replaced');
    replaced = {old, line};
  }
  const id = append(file, entry.folder, id => '\n' + id + ' · ' + day(entry.at) + ' · ' + redact(clip(text, DECISION_CHARS))
    + (entry.reason?.trim() ? ' · Gerekçe: ' + redact(clip(entry.reason.replace(/\s+/g, ' ').trim(), DECISION_CHARS)) : '')
    + (entry.supersedes ? ' · Yerine geçer: ' + entry.supersedes : '') + '\n');
  if (replaced) {
    const now = readFileSync(file, 'utf8');
    writeFileSync(file, now.replace(replaced.line, replaced.line.replace(/^((?:## )?K-\d+ · \d{4}-\d{2}-\d{2})/, '$1 · geçersiz (' + id + ')')));
  }
  return id;
}
// Live entries that share at least two words (stems) and a third of the prompt's words: the best
// matches (newer first on a tie), as many as fit the budget; null when none. A replaced entry is not recalled.
export function recall(files: string | string[], prompt: string, budget = RECALL_BUDGET) {
  const wanted = new Set(stems(prompt));
  if (wanted.size < 2) return null;
  let order = 0;
  const entries = [files].flat().filter(file => existsSync(file)).flatMap(file => readFileSync(file, 'utf8').split(ENTRY).slice(1).map(text => {
    const shared = new Set(stems(text).filter(stem => wanted.has(stem))).size;
    return {text: text.trim(), index: order++, shared, live: !REPLACED.test(text.split('\n')[0]) && !HANDED.test(text)};
  })).filter(item => item.live && item.shared >= 2 && item.shared / wanted.size >= 1 / 3)
    .sort((a, b) => b.shared - a.shared || b.index - a.index);
  const chosen: typeof entries = [];
  let used = 0;
  for (const item of entries.slice(0, RECALL_ENTRIES)) {
    if (used + item.text.length > budget) break;
    chosen.push(item); used += item.text.length;
  }
  // Oldest first, so a later decision reads after the one it overrides.
  return chosen.length ? chosen.sort((a, b) => a.index - b.index).map(item => item.text).join('\n\n') : null;
}
// `orkestra decision add TEXT [--reason R] [--supersedes K-n] [--topic FOLDER]`: the topic folder's
// ledger, else the ledger of the folder the command runs in.
export function decisionCommand(root: string, cwd: string, action: string | undefined, text: string | undefined,
  options: {reason?: string; supersedes?: string; topic?: string}, at = Date.now()) {
  if (action !== 'add' || !text) throw new Error('decision needs add TEXT');
  const topic = options.topic ? resolve(cwd, options.topic) : undefined;
  if (topic && !(existsSync(topic) && statSync(topic).isDirectory())) throw new Error('no folder ' + topic);
  // `--topic` naming the checkout root is the repository's own ledger.
  const own = topic && checkout(topic)?.root === topic ? undefined : topic;
  const file = own ? topicFile(root, own) : projectMemory(root, topic ?? cwd);
  // Ids are per ledger: a replaced id that another ledger this chat reads also holds is ambiguous (K-40 marked
  // the repository's K-27 while meaning the topic's), so the model names the ledger with `--topic`.
  if (options.supersedes && !options.topic) {
    const holders = ledgers(root, cwd).map(path => ({path, line: entryLine(path, options.supersedes!)})).filter(item => item.line);
    if (holders.some(item => item.path !== file)) {
      const base = checkout(resolve(cwd))?.root ?? resolve(cwd);
      throw new Error(options.supersedes + ' is in more than one ledger; add --topic FOLDER:\n' + holders.map(item =>
        '--topic ' + (item.path === file ? base : FOLDER.exec(readFileSync(item.path, 'utf8').slice(0, 1000))?.[1]) + ' → ' + clip(item.line!, 160)).join('\n'));
    }
  }
  const folder = own ?? (checkout(resolve(topic ?? cwd)) ? undefined : resolve(topic ?? cwd));
  return {id: addDecision(file, {text, reason: options.reason, supersedes: options.supersedes, at, folder}), file};
}
