// Where the data root lives, chosen by the user (`settings-location`), and the desktop shortcut that
// opens the settings page (`settings-ui`). The home root keeps `location.json` naming the chosen folder.
import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, copyFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { realPath, renameWithRetry } from './fsutil.mts';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LOCATION_FILE, present, rootInfo } from './state.mts';
import { atomic, contains, parse, validateDevice } from './policy.mts';

const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase()
  || realPath(a).toLowerCase() === realPath(b).toLowerCase();   // through a symlink (ADR-0507)

// Workspaces named in device.yaml: the data root may neither sit inside one nor contain one.
function workspaces(root: string): string[] {
  const file = join(root, 'config', 'device.yaml');
  if (!present(file)) return [];
  const projects = validateDevice(parse(file)).projects ?? {};
  return Object.values(projects).map((entry: any) => entry?.workspace).filter((w): w is string => typeof w === 'string');
}
// A folder inside a git work tree is repository content: an agent working there could rewrite it.
function repository(target: string) {
  for (let dir = resolve(target); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}
// The root's own entries; anything else in a non-empty folder means the folder belongs to something else.
const OWN = /^(?:config|state|migration-conflicts|migrated-v\d+\.json|location\.json|\.orkestra-tasima)$/;
// ADR-0604: the copy is made here and only then renamed into place, so a move cut short never looks finished.
const STAGING = '.orkestra-tasima';
// This machine's own: read from the home folder wherever the data root is.
const HOME_ONLY = new Set(['credentials', 'runtime']);

export type Move = {from: string; to: string; applied: boolean; copied: number; existing: boolean; note: string};
// Dry run unless `apply`: checks the target, then copies config and state (SQLite through the online
// backup, so a database in use is copied consistently) and points the home root at it. The old folder
// stays as it was; the user removes it after checking the new one.
export async function moveRoot(target: string, apply = false, env: NodeJS.ProcessEnv = process.env): Promise<Move> {
  if (typeof target !== 'string' || !isAbsolute(target)) throw new Error('absolute folder path required');
  const to = resolve(target);
  const info = rootInfo(env);
  const from = info.root;
  const base = {from, to, applied: false, copied: 0, existing: false};
  if (same(from, to)) return {...base, note: 'zaten bu klasör kullanılıyor'};
  if (contains(from, to) || contains(to, from)) throw new Error('yeni klasör mevcut klasörün içinde ya da onu içeriyor olamaz');
  for (const workspace of workspaces(from))
    if (contains(workspace, to) || contains(to, workspace))
      throw new Error(`ayar klasörü çalışma klasöründen ayrı olmalı: ${workspace}`);
  const repo = repository(to);
  if (repo) throw new Error(`ayar klasörü bir git deposunun içinde olamaz: ${repo}`);
  if (existsSync(to) && !statSync(to).isDirectory()) throw new Error('hedef bir klasör değil');
  const names = existsSync(to) ? readdirSync(to) : [];
  // A staging folder is an interrupted move: what stands beside it is not a finished settings folder.
  const existing = !names.includes(STAGING) && (names.includes('config') || names.includes('state'));
  if (!existing && names.some(name => !OWN.test(name))) throw new Error('hedef klasör boş değil ve bir ayar klasörü değil');
  const back = same(to, info.home);
  const note = existing ? 'hedefteki mevcut ayarlar kullanılacak; kopyalama yapılmaz'
    : `${from} içeriği kopyalanacak; eski klasör silinmez`;
  if (!apply) return {...base, existing, note};
  let copied = 0;
  if (!existing) {
    const staging = join(to, STAGING);
    rmSync(staging, {recursive: true, force: true});
    mkdirSync(staging, {recursive: true});
    copied = await copyTree(from, staging, HOME_ONLY);
    for (const name of readdirSync(staging)) {
      const target = join(to, name);
      if (name === 'config' || name === 'state') rmSync(target, {recursive: true, force: true});
      else if (existsSync(target)) continue;
      renameWithRetry(join(staging, name), target);
    }
    rmSync(staging, {recursive: true, force: true});
  }
  if (back) { if (existsSync(info.pointer)) unlinkSync(info.pointer); }
  else {
    mkdirSync(info.home, {recursive: true});
    atomic(info.pointer, JSON.stringify({root: to}, null, 2) + '\n');
  }
  return {from, to, applied: true, copied, existing, note: existing ? 'mevcut ayarlar etkin' :
    'kopyalandı; açık oturumlar bir sonraki çağrıda yeni klasörü kullanır, eski klasörü kontrol edip kendin silebilirsin'};
}
async function copyTree(from: string, to: string, skip: Set<string> = new Set()): Promise<number> {
  let count = 0;
  for (const name of readdirSync(from)) {
    if (skip.has(name) || name === LOCATION_FILE || /\.sqlite3-(?:wal|shm|journal)$/.test(name)) continue;
    const source = join(from, name), target = join(to, name);
    const info = statSync(source);
    if (info.isDirectory()) { mkdirSync(target, {recursive: true}); count += await copyTree(source, target); }
    else if (name.endsWith('.sqlite3')) {
      const db = new DatabaseSync(source, {readOnly: true, timeout: 5000});
      try { await backup(db, target); } finally { db.close(); }
      count++;
    } else if (info.isFile()) { copyFileSync(source, target); count++; }
  }
  return count;
}

// ---- desktop shortcut ----------------------------------------------------------------------------
// Double-clicking it runs `settings-ui` in a console window: the page opens in the browser, and
// closing the page (or the window) stops the service.
const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.mts');
export function desktopFolder(platform: string = process.platform, home = homedir()) {
  if (platform === 'win32') {
    // OneDrive and policy may redirect the Desktop; the shell knows where it is.
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath("Desktop")'],
      {encoding: 'utf8', windowsHide: true, timeout: 10000});
    const path = result.stdout?.trim();
    return path && isAbsolute(path) ? path : join(home, 'Desktop');
  }
  if (platform === 'linux') {
    const result = spawnSync('xdg-user-dir', ['DESKTOP'], {encoding: 'utf8', timeout: 5000});
    const path = result.stdout?.trim();
    if (path && isAbsolute(path)) return path;
  }
  return join(home, 'Desktop');
}
export function shortcutFile(platform: string = process.platform, folder = desktopFolder(platform)) {
  const name = platform === 'win32' ? 'Orkestra Ayarları.cmd' : platform === 'darwin' ? 'Orkestra Ayarları.command' : 'orkestra-ayarlari.desktop';
  return join(folder, name);
}
// ADR-0506 K5: Homebrew's versioned path (`…/Cellar/node/26.4.0/bin/node`) is gone after an upgrade; its `opt` link stays.
export const stableNode = (node: string) => node.replace(/^(.*)\/Cellar\/(node(?:@[\w.]+)?)\/[^/]+\/bin\/node$/, '$1/opt/$2/bin/node');
export function shortcutText(platform: string = process.platform, node = stableNode(process.execPath), cli = CLI) {
  if (platform === 'win32')
    return ['@echo off', 'chcp 65001 >nul', 'title Orkestra Ayarları',
      'echo Ayar sayfası tarayıcıda açılıyor. Sayfayı kapatınca bu pencere de kapanır.',
      `"${node}" "${cli}" settings-ui`, 'if errorlevel 1 pause', ''].join('\r\n');
  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  if (platform === 'darwin')
    return ['#!/bin/sh', 'echo "Ayar sayfası tarayıcıda açılıyor. Sayfayı kapatınca servis durur."',
      `exec ${quoted(node)} ${quoted(cli)} settings-ui`, ''].join('\n');
  return ['[Desktop Entry]', 'Type=Application', 'Name=Orkestra Ayarları', 'Terminal=true',
    `Exec="${node}" "${cli}" settings-ui`, ''].join('\n');
}
// Creates or refreshes the shortcut. Once created, a shortcut the user deleted is not brought back:
// `state/shortcut-v1.json` remembers it (an explicit `settings-ui --shortcut` creates it again).
export function ensureShortcut(root: string, options: {force?: boolean; platform?: string; folder?: string} = {}) {
  const platform = options.platform ?? process.platform;
  const marker = join(root, 'state', 'shortcut-v1.json');
  const file = shortcutFile(platform, options.folder ?? desktopFolder(platform));
  const text = shortcutText(platform);
  const made = existsSync(marker);
  if (!options.force && made && !existsSync(file)) return {path: file, created: false, reason: 'kullanıcı silmiş'};
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return {path: file, created: false, reason: 'güncel'};
  mkdirSync(dirname(file), {recursive: true});
  writeFileSync(file, text, 'utf8');
  if (platform !== 'win32') chmodSync(file, 0o755);
  mkdirSync(dirname(marker), {recursive: true});
  writeFileSync(marker, JSON.stringify({path: file, at: new Date().toISOString()}) + '\n');
  return {path: file, created: true};
}

// ---- user command (ADR-0412) ---------------------------------------------------------------------
// `orkestra …` in the user's terminal runs the product CLI through the installed package's stable entry
// (entry.mjs, ADR-0406), which picks the newest signed product. Every session start rewrites it, so it
// follows the package when an update moves it. A file of that name the product did not write is left alone;
// the one the removed Python product wrote (ADR-0202, "orkestra kisayol kur") is replaced.
const COMMAND_MARK = 'orkestra user command (ADR-0412)';
const OURS = /orkestra user command \(ADR-0412\)|Uretildi: orkestra kisayol kur/;
export const commandFolder = (home = homedir()) => join(home, '.local', 'bin');
export function commandFiles(platform: string = process.platform, folder = commandFolder()) {
  const sh = join(folder, 'orkestra');
  return platform === 'win32' ? [join(folder, 'orkestra.cmd'), sh] : [sh];
}
export function commandText(kind: 'cmd' | 'sh', packageRoot: string, node = stableNode(process.execPath)) {
  if (kind === 'cmd') {
    const esc = (text: string) => text.replaceAll('%', '%%');
    const entry = esc(join(packageRoot, 'entry.mjs'));
    return ['@echo off', `rem ${COMMAND_MARK}: every Claude Code session start rewrites this file; do not edit.`,
      'setlocal', `set "ORKESTRA_NODE=${esc(node)}"`, 'if not exist "%ORKESTRA_NODE%" set "ORKESTRA_NODE=node"',
      `if not exist "${entry}" (`,
      `  echo orkestra: paket klasoru yok: ${esc(packageRoot)}. Yeni bir Claude Code oturumu acinca komut yenilenir. 1>&2`,
      '  exit /b 127', ')', `"%ORKESTRA_NODE%" "${entry}" cli.mts %*`, 'exit /b %errorlevel%', ''].join('\r\n');
  }
  const slash = (text: string) => text.replaceAll('\\', '/');
  const quoted = (text: string) => `'${slash(text).replaceAll("'", `'\\''`)}'`;
  const entry = join(packageRoot, 'entry.mjs');
  return ['#!/bin/sh', `# ${COMMAND_MARK}: every Claude Code session start rewrites this file; do not edit.`,
    `N=${quoted(node)}`, '[ -x "$N" ] || N=node', `E=${quoted(entry)}`,
    `[ -f "$E" ] || { echo ${quoted(`orkestra: paket klasoru yok: ${packageRoot}. Yeni bir Claude Code oturumu acinca komut yenilenir.`)} >&2; exit 127; }`,
    // A node that aborts on start (a library Homebrew upgraded away) is named with its fix; a normal run costs nothing more.
    '"$N" "$E" cli.mts "$@"', 's=$?',
    '[ $s -lt 126 ] || "$N" -e 0 >/dev/null 2>&1 || echo "orkestra: node acilmiyor ($N); Homebrew ise: brew reinstall node" >&2',
    'exit $s', ''].join('\n');
}
export type CommandFile = {path: string; written: boolean; reason: 'yazıldı' | 'güncel' | 'başkasının dosyası'};
export function ensureCommand(packageRoot: string, options: {platform?: string; folder?: string; node?: string} = {}): CommandFile[] {
  const platform = options.platform ?? process.platform;
  return commandFiles(platform, options.folder ?? commandFolder()).map(path => {
    const text = commandText(path.endsWith('.cmd') ? 'cmd' : 'sh', packageRoot, options.node === undefined ? undefined : stableNode(options.node));
    if (existsSync(path)) {
      const old = readFileSync(path, 'utf8');
      if (old === text) return {path, written: false, reason: 'güncel'};
      if (!OURS.test(old)) return {path, written: false, reason: 'başkasının dosyası'};
    }
    mkdirSync(dirname(path), {recursive: true});
    atomic(path, text);
    if (platform !== 'win32') chmodSync(path, 0o755);
    return {path, written: true, reason: 'yazıldı'};
  });
}
// doctor: is the command there, the product's own, pointing at a package that exists, on PATH?
export function commandStatus(options: {platform?: string; folder?: string; path?: string} = {}) {
  const platform = options.platform ?? process.platform;
  const folder = options.folder ?? commandFolder();
  const [file] = commandFiles(platform, folder);
  if (!existsSync(file)) return {status: 'warn' as const, detail: `${file} yok; bir Claude Code oturumu açınca yazılır`};
  const text = readFileSync(file, 'utf8');
  if (!text.includes(COMMAND_MARK)) return {status: 'warn' as const, detail: OURS.test(text)
    ? `${file} kaldırılmış eski üründen kalma ve çalışmıyor; bir Claude Code oturumu açınca yenilenir`
    : `${file} orkestra'nın değil; orkestra komutu bu dosyayı çalıştırır`};
  // The sh form writes a quote in the path as '\'' (commandText); the path may hold one.
  const entry = /"([^"]+entry\.mjs)"|E='((?:[^']|'\\'')+entry\.mjs)'/.exec(text);
  const target = entry?.[1] ?? entry?.[2]?.replaceAll("'\\''", "'");
  if (!target || !existsSync(target)) return {status: 'warn' as const, detail: `${file} artık olmayan paketi gösteriyor (${target ?? '?'}); bir Claude Code oturumu açınca yenilenir`};
  const sep = platform === 'win32' ? ';' : ':';
  const onPath = (options.path ?? process.env.PATH ?? '').split(sep).some(dir => dir && same(dir, folder));
  if (!onPath) return {status: 'warn' as const, detail: `${file} hazır ama ${folder} PATH'te değil; orkestra komutu için klasörü PATH'e ekle`};
  return {status: 'ok' as const, detail: `${file} → ${target}`};
}
