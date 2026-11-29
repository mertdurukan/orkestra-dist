// Where the data root lives, chosen by the user (`settings-location`), and the desktop shortcut that
// opens the settings page (`settings-ui`). The home root keeps `location.json` naming the chosen folder.
import { DatabaseSync, backup } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, copyFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { LOCATION_FILE, present, rootInfo } from './state.mts';
import { atomic, contains, parse, validateDevice } from './policy.mts';

const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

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
const OWN = /^(?:config|state|migration-conflicts|migrated-v\d+\.json|location\.json)$/;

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
  const names = existsSync(to) ? readdirSync(to) : [];
  if (existsSync(to) && !statSync(to).isDirectory()) throw new Error('hedef bir klasör değil');
  const existing = names.includes('config') || names.includes('state');
  if (!existing && names.some(name => !OWN.test(name))) throw new Error('hedef klasör boş değil ve bir ayar klasörü değil');
  const back = same(to, info.home);
  const note = existing ? 'hedefteki mevcut ayarlar kullanılacak; kopyalama yapılmaz'
    : `${from} içeriği kopyalanacak; eski klasör silinmez`;
  if (!apply) return {...base, existing, note};
  let copied = 0;
  if (!existing) {
    mkdirSync(to, {recursive: true});
    copied = await copyTree(from, to);
  }
  if (back) { if (existsSync(info.pointer)) unlinkSync(info.pointer); }
  else {
    mkdirSync(info.home, {recursive: true});
    atomic(info.pointer, JSON.stringify({root: to}, null, 2) + '\n');
  }
  return {from, to, applied: true, copied, existing, note: existing ? 'mevcut ayarlar etkin' :
    'kopyalandı; açık oturumlar bir sonraki çağrıda yeni klasörü kullanır, eski klasörü kontrol edip kendin silebilirsin'};
}
async function copyTree(from: string, to: string): Promise<number> {
  let count = 0;
  for (const name of readdirSync(from)) {
    if (name === LOCATION_FILE || /\.sqlite3-(?:wal|shm|journal)$/.test(name)) continue;
    const source = join(from, name), target = join(to, name);
    const info = statSync(source);
    if (info.isDirectory()) { mkdirSync(target, {recursive: true}); count += await copyTree(source, target); }
    else if (name.endsWith('.sqlite3')) {
      const db = new DatabaseSync(source, {readOnly: true});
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
export function shortcutText(platform: string = process.platform, node = process.execPath, cli = CLI) {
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
