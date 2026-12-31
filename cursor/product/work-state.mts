// Work state document (ADR-0473 C1): one Markdown file per work folder, kept up to date while the work
// runs, so a new chat reads the work's state from a file instead of from the chat that ended.
// A work folder is the innermost topic folder that has a decision ledger (ADR-0448, `orkestra decision add
// --topic`), else the git checkout, else the folder itself. Writers, all at the moment the fact happens:
// - the hook: every document read (path, size, modification time, the range read) and the summary a
//   subagent returned for a `Document: <path>` line of its prompt (C2);
// - the hook at handoff: the open work of the model's handoff state block (ADR-0434);
// - the model: `orkestra work add result|open TEXT [--where PATH]` and `orkestra work done N`.
// ADR-0599: open work and results belong to one chat and its successors (`chain`, the first chat's key); only the
// documents read are shared by the whole work folder. Without a chain (no session id) all stay in the shared file.
// Decisions stay in the decision ledger; the view shows its live entries, so nothing is kept twice.
// The handoff document shows the view and names the file; it never rewrites it from the chat.
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {homedir} from 'node:os';
import {digest, redact} from './state.mts';
import {checkout, repositoryLedger, topicFile} from './memory.mts';
import {realPath, renameWithRetry} from './fsutil.mts';

export const SECTIONS = ['Open work', 'Results', 'Documents read'] as const;
type Section = typeof SECTIONS[number];
export const LIMITS: Record<Section, number> = {'Open work': 20, 'Results': 30, 'Documents read': 40};
export const SUMMARY_CHARS = 700, ENTRY_CHARS = 400, VIEW_CHARS = 8000, VIEW_DECISIONS = 8;
const FOLDER = /^Folder: (.+)$/m;
const LEDGER_FOLDER = /^Klasör: (.+)$/m;
const DOC_KEY = /^- `([^`]+)`/;
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + ' […]' : text;
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
const key = (path: string) => resolve(path).toLowerCase().replaceAll('\\', '/');
const slug = (name: string) => name.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 40) || 'is';
const inside = (parent: string, child: string) => { const path = relative(parent, child); return !path.startsWith('..') && !isAbsolute(path); };
const within = (parent: string, child: string) => inside(parent, child) || inside(realPath(parent), realPath(child));   // through a symlink (ADR-0507)

// Topic folders that have a ledger (their `Klasör:` line), longest first.
function topicFolders(root: string) {
  const dir = join(root, 'state', 'memory');
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.md')); } catch { return []; }
  return names.map(name => LEDGER_FOLDER.exec(readFileSync(join(dir, name), 'utf8').slice(0, 1000))?.[1]?.trim())
    // The home folder is no topic: every path under it (Orkestra, other projects) would join one work.
    .filter((folder): folder is string => !!folder && key(folder) !== key(homedir())).sort((a, b) => b.length - a.length);
}
// The work folder a path belongs to and that work's decision ledger.
export function workFolder(root: string, path: string): {folder: string; ledger: string} {
  const target = resolve(path);
  const topic = topicFolders(root).find(folder => within(folder, target));
  if (topic) return {folder: topic, ledger: topicFile(root, topic)};
  const found = checkout(existsSync(target) && statSync(target).isFile() ? dirname(target) : target);
  if (found) return {folder: found.root, ledger: repositoryLedger(root, found)};
  const folder = existsSync(target) && statSync(target).isFile() ? dirname(target) : target;
  return {folder, ledger: topicFile(root, folder)};
}
// Worktrees of one repository share one document: the key is the ledger (shared git folder), the folder is shown.
// The name comes from the ledger too (live 05.12.2026: three worktrees of one repository kept three files of one key);
// the newest file under an older, folder-named name is taken over.
export function workFile(root: string, work: {folder: string; ledger: string}, chain?: string) {
  const dir = join(root, 'state', 'memory', 'work'), tail = '-' + digest(['work', key(work.ledger), ...(chain ? [chain] : [])]).slice(0, 8) + '.md';
  const file = join(dir, slug(basename(work.ledger, '.md').replace(/-[0-9a-f]{8}$/, '')) + tail);
  if (existsSync(file)) return file;
  let names: string[] = [];
  try { names = readdirSync(dir).filter(name => name.endsWith(tail)); } catch { return file; }
  const old = names.map(name => join(dir, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (old) try { renameWithRetry(old, file); } catch { return old; }
  return file;
}

type Work = {folder: string; sections: Record<Section, string[]>};
function parse(text: string, folder: string): Work {
  const sections = Object.fromEntries(SECTIONS.map(name => [name, [] as string[]])) as Record<Section, string[]>;
  let current: Section | null = null;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^## (.+)$/.exec(line)?.[1] as Section | undefined;
    if (heading) { current = SECTIONS.includes(heading) ? heading : null; continue; }
    if (current && line.startsWith('- ')) sections[current].push(line);
  }
  return {folder: FOLDER.exec(text)?.[1]?.trim() ?? folder, sections};
}
export function readWork(file: string, folder = ''): Work {
  return parse(existsSync(file) ? readFileSync(file, 'utf8') : '', folder);
}
function write(file: string, work: Work, ledger: string, at: number) {
  const body = ['# Work state', '', 'Folder: ' + work.folder, 'Decision ledger: ' + ledger,
    'Updated: ' + new Date(at).toISOString().slice(0, 16) + 'Z', '',
    'Kept by Orkestra while the work runs (ADR-0473). Add: `orkestra work add result|open TEXT [--where PATH]`; close: `orkestra work done N`.',
    ...SECTIONS.flatMap(name => ['', '## ' + name, ...work.sections[name].slice(-LIMITS[name])])].join('\n') + '\n';
  mkdirSync(dirname(file), {recursive: true});
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, body, 'utf8');
  renameWithRetry(temp, file);
}
function update(root: string, path: string, change: (work: Work) => void, at: number, chain?: string) {
  const target = workFolder(root, path), file = workFile(root, target, chain);
  const work = readWork(file, target.folder);
  change(work);
  write(file, work, target.ledger, at);
  return file;
}
// The user's calendar day: at 01:33 in Istanbul the UTC date is still yesterday.
const day = (at: number) => { const date = new Date(at); return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0'); };
// An item copied back from a view carries its number and date; the new line gets one date only.
const undated = (item: string) => item.replace(/^- /, '').replace(/^(?:\d+\. )?\d{4}-\d{2}-\d{2} · /, '');
// A document read: one line per path, the newest read last. `summary` replaces the range note.
export type DocumentNote = {bytes: number; modified: number; range?: string; summary?: string};
// Keep the filesystem's full mtimeMs. Legacy minute-only records intentionally miss once.
const version = (note: Pick<DocumentNote, 'bytes' | 'modified'>) =>
  ' · ' + note.bytes + ' bytes · modified ' + note.modified + ' ms · ';
export function documentLine(path: string, note: DocumentNote, at: number) {
  const tail = note.summary ? 'summary: ' + redact(clip(flat(note.summary), SUMMARY_CHARS)) : 'read: ' + (note.range ?? 'whole');
  return '- `' + resolve(path) + '`' + version(note) + day(at) + ' · ' + tail;
}
export function noteDocument(root: string, path: string, note: DocumentNote, at = Date.now()) {
  return update(root, path, work => {
    const list = work.sections['Documents read'], wanted = key(path);
    const at0 = list.findIndex(line => { const found = DOC_KEY.exec(line)?.[1]; return !!found && key(found) === wanted; });
    const old = at0 >= 0 ? list.splice(at0, 1)[0] : null;
    // A range read of an unchanged document keeps the summary a subagent wrote.
    const kept = !note.summary && old && sameVersion(old, note) ? /· (summary: .*)$/.exec(old)?.[1] : null;
    list.push(kept ? documentLine(path, note, at).replace(/· read: .*$/, '· ' + kept) : documentLine(path, note, at));
  }, at);
}
const sameVersion = (line: string, note: Pick<DocumentNote, 'bytes' | 'modified'>) =>
  line.includes(version(note));
// The summary kept for this version of a document, or null.
export function knownSummary(root: string, path: string, note: Pick<DocumentNote, 'bytes' | 'modified'>) {
  const target = workFolder(root, path), file = workFile(root, target);
  if (!existsSync(file)) return null;
  const wanted = key(path);
  const line = readWork(file).sections['Documents read'].find(item => { const found = DOC_KEY.exec(item)?.[1]; return !!found && key(found) === wanted; });
  return line && sameVersion(line, note) ? /· summary: (.*)$/.exec(line)?.[1] ?? null : null;
}
// The open work of a handoff state block replaces the section: it is the chat's newest list, next step first.
export function noteOpenWork(root: string, folder: string, items: string[], at = Date.now(), chain?: string) {
  if (!items.length) return null;
  return update(root, folder, work => {
    work.sections['Open work'] = items.map(item => '- ' + day(at) + ' · ' + redact(clip(flat(undated(item)), ENTRY_CHARS)));
  }, at, chain);
}

// The results of a handoff state block join the section; a line already there is not added again.
export function noteResults(root: string, folder: string, items: string[], at = Date.now(), chain?: string) {
  if (!items.length) return null;
  const bare = (line: string) => flat(line.replace(/^- (?:\d{4}-\d{2}-\d{2} · )?/, '')).toLowerCase();
  return update(root, folder, work => {
    const seen = new Set(work.sections.Results.map(bare));
    for (const item of items) {
      const text = redact(clip(flat(undated(item)), ENTRY_CHARS));
      if (!seen.has(text.toLowerCase())) { work.sections.Results.push('- ' + day(at) + ' · ' + text); seen.add(text.toLowerCase()); }
    }
  }, at, chain);
}
// `orkestra work show | add result|open TEXT [--where PATH] | done N [--topic FOLDER]`.
export function workCommand(root: string, cwd: string, action: string | undefined, args: {kind?: string; text?: string; where?: string; topic?: string}, at = Date.now(), chain?: string) {
  const place = args.topic ? resolve(cwd, args.topic) : resolve(cwd);
  if (args.topic && !(existsSync(place) && statSync(place).isDirectory())) throw new Error('no folder ' + place);
  const target = args.topic ? {folder: place, ledger: topicFile(root, place)} : workFolder(root, place);
  const file = workFile(root, target, chain);
  if (action === 'show') return {file, text: existsSync(file) ? readFileSync(file, 'utf8') : null};
  const work = readWork(file, target.folder);
  if (action === 'add') {
    const section: Section | null = args.kind === 'result' ? 'Results' : args.kind === 'open' ? 'Open work' : null;
    const text = flat(args.text ?? '');
    if (!section || !text) throw new Error('work add result|open TEXT [--where PATH]');
    const where = args.where ? ' · where: ' + resolve(cwd, args.where) : '';
    work.sections[section].push('- ' + day(at) + ' · ' + redact(clip(text, ENTRY_CHARS)) + where);
  } else if (action === 'done') {
    const index = Number(args.text) - 1, list = work.sections['Open work'];
    if (!Number.isInteger(index) || !list[index]) throw new Error('work done N: N is the open item number, 1..' + list.length);
    const [item] = list.splice(index, 1);
    work.sections.Results.push('- ' + day(at) + ' · done: ' + item.replace(/^- (?:\d{4}-\d{2}-\d{2} · )?/, ''));
  } else throw new Error('work show | work add result|open TEXT [--where PATH] | work done N');
  write(file, work, target.ledger, at);
  return {file, open: work.sections['Open work'].length, results: work.sections.Results.length};
}

// The view a handoff shows: the file with its open items numbered and the ledger's live decisions.
export function workView(root: string, folder: string, chain?: string) {
  const target = workFolder(root, folder), file = workFile(root, target, chain), shared = workFile(root, target);
  if (!existsSync(file) && !existsSync(shared)) return null;
  const work = readWork(file, target.folder);
  if (chain) work.sections['Documents read'] = readWork(shared).sections['Documents read'];
  const ledger = existsSync(target.ledger) ? readFileSync(target.ledger, 'utf8') : '';
  const decisions = ledger.split(/\n(?=## |K-\d+ · )/).slice(1).filter(entry => !/ · geçersiz \(K-\d+\)/.test(entry.split('\n')[0]))
    .slice(-VIEW_DECISIONS).map(entry => '- ' + clip(flat(entry.replace(/^## /, '')), ENTRY_CHARS));
  // ADR-0607: the view is cut at its end, so the newest results come first; a document without a summary says nothing.
  const summaries = work.sections['Documents read'].filter(line => line.includes(' · summary: '));
  const lines = ['Folder: ' + work.folder, 'File: ' + file + ' (the work\'s state; update it with `orkestra work add|done`, do not rewrite it)',
    ...(decisions.length ? ['', '### Decisions (live entries of ' + target.ledger + ')', ...decisions] : []),
    '', '### Open work', ...(work.sections['Open work'].length ? work.sections['Open work'].map((line, index) => line.replace(/^- /, (index + 1) + '. ')) : ['- none recorded']),
    ...(work.sections.Results.length ? ['', '### Results', ...[...work.sections.Results].reverse()] : []),
    ...(summaries.length ? ['', '### Documents read (a summary here stands for the document while its size and time match; read again only what it lacks)',
      ...summaries] : [])];
  return clip(lines.join('\n'), VIEW_CHARS);
}
