// ADR-0505: a handoff travels to another machine. The sync repository carries the handoff records and documents
// (`portable.mts`); here a record written elsewhere is found, its document's paths are mapped for this machine,
// and a new chat that starts with `/devam` takes over the newest handoff of its folder not yet taken here.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, hostname } from 'node:os';
import { mapped, pathMap } from './memory.mts';
import { computerName } from './ceiling-measure.mts';

export const WAIT_DAYS = 14;
// The `/devam` command as the first message (revision 1: a command, not the words "devam et", which also
// answer a question in a chat that is no successor).
export const CONTINUE = /^\s*\/(?:orkestra:)?devam\s*$/i;
export type TravelRecord = {name: string; document: string; at: string; from_session: string; successor?: string; device?: string; task?: string;
  directory: string; key: string;
  // ADR-0535: a live record (rewritten at every turn end of a chat still open): its platform, the key the chat took,
  // and the snapshot of its work tree pushed to the project's origin.
  live?: boolean; platform?: string; taken?: string; snapshot?: {ref: string; sha: string};
  snapshot_status?: 'current' | 'pending' | 'disabled'; previous_snapshot?: {ref: string; sha: string}};
// ADR-0535: live records, one folder per machine: `state/live/<device>`.
export function liveDirectories(root: string) {
  const base = join(root, 'state', 'live');
  try { return readdirSync(base, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => join(base, entry.name)); } catch { return []; }
}
// A live record is taken as it stood: the chat may go on after it was taken here, and its later state waits again.
export const takenKey = (record: Pick<TravelRecord, 'key' | 'live' | 'at'>) => record.live ? record.key + '@' + record.at : record.key;

// Every handoff folder of this machine: `state/handoffs/<platform>` and the project stores' `state/<platform>/<project>/handoffs`.
export function handoffDirectories(root: string, platform?: string) {
  const state = join(root, 'state'), found: string[] = [];
  const list = (path: string) => { try { return readdirSync(path, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name); } catch { return []; } };
  for (const name of list(join(state, 'handoffs'))) if (!platform || name === platform) found.push(join(state, 'handoffs', name));
  for (const name of list(state)) {
    if (name === 'handoffs' || (platform && name !== platform)) continue;
    for (const project of list(join(state, name))) if (existsSync(join(state, name, project, 'handoffs'))) found.push(join(state, name, project, 'handoffs'));
  }
  return found;
}
// Written on this machine: its device, or (records before ADR-0505) its document at the path it was written to.
// ADR-0535: live records name the machine by its computer name (macOS: hostname() may be an IP address).
let names: Set<string> | undefined;
const thisMachine = () => names ??= new Set([hostname(), computerName()]);
export const isLocal = (record: Pick<TravelRecord, 'device' | 'document'>) => record.device ? thisMachine().has(record.device) || record.device === process.env.ORKESTRA_DEVICE : existsSync(record.document);

const takenFile = (root: string) => join(root, 'state', 'handoffs-taken.json');
export function takenHere(root: string): Set<string> {
  try { return new Set(JSON.parse(readFileSync(takenFile(root), 'utf8'))); } catch { return new Set(); }
}
// A record from another machine is never rewritten here (only its own machine writes it, so the sync has no
// conflict); this machine keeps the keys it took in a file of its own.
export function markTaken(root: string, key: string) {
  const taken = takenHere(root);
  if (taken.has(key)) return;
  taken.add(key);
  mkdirSync(dirname(takenFile(root)), {recursive: true});
  writeFileSync(takenFile(root), JSON.stringify([...taken].sort(), null, 1) + '\n');
}

const DRIVE = /^[A-Za-z]:[\\/]/;
const norm = (path: string) => resolve(path).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const project = (path: string) => path.replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, '');
// A folder of another machine here: the path map, else the same relative path under the home folder.
export function localFolder(root: string, path: string, home: string = homedir()) {
  const base = project(path.trim()), via = mapped(root, base);
  if (existsSync(via)) return via;
  const parts = base.slice(DRIVE.test(base) ? 2 : 0).split(/[\\/]+/).filter(Boolean);
  for (let index = 0; index < parts.length; index++) if (existsSync(join(home, ...parts.slice(index)))) return join(home, ...parts.slice(index));
  return null;
}
// The other machine's paths in a document: the path map, and its Orkestra folder (before `state` in the record's
// document path) to this one. Backslashes after a mapped Windows prefix become slashes on macOS/Linux.
export function mapText(root: string, text: string, document: string, platform: string = process.platform) {
  const pairs = pathMap(root), at = document.search(/[\\/]state[\\/]/);
  if (at > 0) pairs.push([document.slice(0, at), root]);
  for (const [from, to] of pairs.sort((a, b) => b[0].length - a[0].length)) {
    const parts = from.split(/[\\/]+/).filter(Boolean).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!parts.length) continue;
    const prefix = (from.startsWith('/') ? '[\\\\/]' : '') + parts.join('[\\\\/]+');
    const pattern = new RegExp(prefix + '((?:[\\\\/][^\\n`\'"<>|*?)\\],;]*)?)(?![\\w.-])', 'gi');
    text = text.replace(pattern, (_, rest: string) => {
      const tail = platform === 'win32' ? rest : rest.replaceAll('\\', '/');
      return to.replace(/[\\/]+$/, '') + tail;
    });
  }
  return text;
}
// The record's document on this machine, paths mapped when it came from another one.
export function documentHere(root: string, record: Pick<TravelRecord, 'document' | 'device' | 'directory' | 'key'>) {
  const local = isLocal(record);
  const path = [record.document, mapped(root, record.document), join(record.directory, record.key + '.md')].find(path => existsSync(path));
  if (!path) return null;
  const text = readFileSync(path, 'utf8');
  return {path, text: local ? text : mapText(root, text, record.document)};
}
export function findRecord(root: string, key: string, directories: string[] = []): TravelRecord | null {
  if (!/^[0-9a-f]{16}$/.test(key)) return null;
  for (const directory of [...directories, ...handoffDirectories(root), ...liveDirectories(root)]) {
    try { return {...JSON.parse(readFileSync(join(directory, key + '.json'), 'utf8')), directory, key}; } catch { /* next */ }
  }
  return null;
}
// The work folders a document names (`- folder:`, `- project folder:`).
const folders = (text: string) => [...text.matchAll(/^- (?:project )?folder: (.+)$/gm)].map(match => match[1].trim());

export type Waiting = TravelRecord & {folder: string | null};
// Handoffs waiting on this machine, newest first: written in the last WAIT_DAYS, not taken here, not followed
// by a later handoff of their successor, a local one not taken by a successor. With `cwd` only its folder's, and
// only those newer than the newest of its folder taken here.
export function waitingHandoffs(root: string, options: {platform?: string; cwd?: string; now?: number; home?: string; foreign?: boolean} = {}) {
  const now = options.now ?? Date.now(), taken = takenHere(root), records: TravelRecord[] = [];
  for (const directory of [...handoffDirectories(root, options.platform), ...liveDirectories(root)]) {
    let names: string[] = [];
    try { names = readdirSync(directory).filter(name => /^[0-9a-f]{16}\.json$/.test(name)); } catch { continue; }
    for (const name of names) {
      try { records.push({...JSON.parse(readFileSync(join(directory, name), 'utf8')), directory, key: name.slice(0, 16)}); } catch { /* unreadable */ }
    }
  }
  const followed = new Set(records.map(record => record.from_session));
  // ADR-0535: a chat that handed off is its handoff record; a chat taken over by a live chat waits no more.
  const handed = new Set(records.filter(record => !record.live).map(record => record.key));
  const superseded = new Set(records.flatMap(record => record.live && record.taken ? [record.taken] : []));
  const recent = records.filter(record => now - Date.parse(record.at) <= WAIT_DAYS * 86400_000)
    .filter(record => !(record.live && (handed.has(record.key) || (options.platform && record.platform !== options.platform))) && !superseded.has(record.key))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const here = options.cwd ? norm(project(options.cwd)) : null;
  const result: Waiting[] = [];
  for (const record of recent) {
    const document = documentHere(root, record);
    if (!document) continue;
    const local = isLocal(record);
    const folder = folders(document.text).map(path => local ? project(path) : localFolder(root, path, options.home)).find(Boolean) ?? null;
    if (here && (!folder || norm(folder) !== here)) continue;
    if (taken.has(takenKey(record))) { if (here) break; continue; }
    if ((record.successor && followed.has(record.successor)) || (local && record.successor) || (options.foreign && (local || record.live))) continue;
    result.push({...record, folder});
  }
  return result;
}
