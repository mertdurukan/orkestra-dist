// Hook programs (ADR-0517): the sync repository carries Claude Code's settings.json, hooks included, to every
// device; the programs those hooks call do not travel with it. A hook whose program is missing fails on every
// tool call and its saving is lost (13.12.2026: `rtk hook claude` came to a Mac without rtk). After each sync,
// setup and doctor --repair, a missing program with a known package is installed with the device's package
// manager; one with no known package, or an install that fails, is written to `state/hook-tools.json` and doctor
// names it with the command to run. A failed install is retried after RETRY_MS, not on every two-minute sync.
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {atomicWrite} from './lean.mts';
import type {Run} from './portable.mts';

export const RETRY_MS = 24 * 3600_000;
// Program -> install command per platform; only package managers (never a downloaded script run unseen).
export const KNOWN_PACKAGES: Record<string, Partial<Record<NodeJS.Platform, string[]>>> = {
  rtk: {
    darwin: ['brew', 'install', 'rtk'],
    linux: ['brew', 'install', 'rtk'],
    win32: ['winget', 'install', '--id', 'rtk-ai.rtk', '--exact', '--silent', '--accept-source-agreements', '--accept-package-agreements'],
  },
};
// Program -> upgrade command per platform (ADR-0525): an installed program is kept current, at most once a day.
export const KNOWN_UPGRADES: Record<string, Partial<Record<NodeJS.Platform, string[]>>> = {
  rtk: {
    darwin: ['brew', 'upgrade', 'rtk'],
    linux: ['brew', 'upgrade', 'rtk'],
    win32: ['winget', 'upgrade', '--id', 'rtk-ai.rtk', '--exact', '--silent', '--accept-source-agreements', '--accept-package-agreements'],
  },
};
// Interpreters and shell words a hook command may start with; never a program to install.
const SHELL = new Set(['node', 'sh', 'bash', 'zsh', 'cmd', 'powershell', 'pwsh', 'python', 'python3', 'env', 'exec', 'npx']);

// The program each hook command of `<claudeDir>/settings.json` starts with (the first word, quotes removed).
export function hookPrograms(claudeDir: string): string[] {
  let settings: any;
  try { settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8')); } catch { return []; }
  const found = new Set<string>();
  for (const groups of Object.values(settings?.hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) for (const hook of group?.hooks ?? []) {
      if (hook?.type !== 'command' || typeof hook.command !== 'string') continue;
      const first = hook.command.trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
      const word = first ? first[1] ?? first[2] ?? first[3] : '';
      if (!word || word.includes('$') || word.includes('%') || /^[A-Z_]+=/.test(word)) continue;
      const name = word.replace(/\.exe$/i, '');
      if (!SHELL.has(name.toLowerCase())) found.add(word);
    }
  }
  return [...found].sort();
}

// Plugins the synced settings.json turns on (enabledPlugins true) from a GitHub marketplace it names
// (extraKnownMarketplaces); the plugin itself does not travel with the settings. Orkestra's own plugin is setup's job.
const REPO = /^[\w.-]+\/[\w.-]+$/;
export function syncedPlugins(claudeDir: string): {key: string; repo: string}[] {
  let settings: any;
  try { settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8')); } catch { return []; }
  const found: {key: string; repo: string}[] = [];
  for (const [key, on] of Object.entries(settings?.enabledPlugins ?? {})) {
    const marketplace = key.split('@')[1];
    const source = settings?.extraKnownMarketplaces?.[marketplace]?.source;
    if (on !== true || !marketplace || marketplace === 'orkestra' || source?.source !== 'github' || !REPO.test(source?.repo ?? '')) continue;
    found.push({key, repo: source.repo});
  }
  return found.sort((a, b) => a.key.localeCompare(b.key));
}
const pluginInstalled = (claudeDir: string, key: string) => {
  try { return Array.isArray(JSON.parse(readFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')).plugins?.[key]); } catch { return false; }
};

// `program` on PATH (with PATHEXT on Windows), or an absolute path that exists.
export function onPath(program: string, path: string | undefined, platform: NodeJS.Platform = process.platform, pathext = process.env.PATHEXT) {
  if (isAbsolute(program)) return existsSync(program);
  const extensions = platform === 'win32' ? ['', ...(pathext ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : [''];
  const separator = platform === 'win32' ? ';' : ':';
  return (path ?? '').split(separator).filter(Boolean).some(dir => extensions.some(extension => {
    try { return statSync(join(dir, program + extension)).isFile(); } catch { return false; }
  }));
}

// Where the package manager is when the session's PATH lacks it (a GUI app on macOS starts without Homebrew's folder).
const MANAGER_PATHS: Record<string, string[]> = {brew: ['/opt/homebrew/bin', '/usr/local/bin', '/home/linuxbrew/.linuxbrew/bin']};

export type ToolState = {program: string; state: 'present' | 'installed' | 'upgraded' | 'failed' | 'unknown'; command?: string; error?: string; at?: string;
  checked?: string; version?: string; from?: string};
export type EnsureOptions = {run: Run; platform?: NodeJS.Platform; path?: string; now?: number; install?: boolean; force?: boolean};
const recordFile = (root: string) => join(root, 'state', 'hook-tools.json');
const commandText = (command: string[]) => command.map(part => /\s/.test(part) ? `"${part}"` : part).join(' ');
// The package manager's executable: on PATH, else in a known folder (Homebrew outside a GUI app's PATH).
// On Windows the name itself: winget is an App Execution Alias (WindowsApps), which fs.stat does not take for a file
// (14.12.2026: "winget bulunamadı" on a device where winget runs); process creation resolves it, a missing one fails there.
const managerFor = (manager: string, path: string | undefined, platform: NodeJS.Platform) => platform === 'win32' ? manager
  : onPath(manager, path, platform) ? manager : MANAGER_PATHS[manager]?.map(dir => join(dir, manager)).find(file => existsSync(file));

export function readRecord(root: string): ToolState[] {
  try { return JSON.parse(readFileSync(recordFile(root), 'utf8')).tools ?? []; } catch { return []; }
}

// Every hook program's state on this device; with `install`, a missing one with a known package is installed.
// The result is written to `state/hook-tools.json` (the durable record doctor reads), never thrown.
export function ensureHookTools(root: string, claudeDir: string, options: EnsureOptions): ToolState[] {
  const platform = options.platform ?? process.platform, now = options.now ?? Date.now(), run = options.run;
  let path = options.path ?? process.env.PATH ?? process.env.Path;
  const before = new Map(readRecord(root).map(entry => [entry.program, entry]));
  const result: ToolState[] = [];
  for (const program of hookPrograms(claudeDir)) {
    if (onPath(program, path, platform)) { result.push(upgradeTool(program, path, platform, now, options, before.get(program))); continue; }
    const command = KNOWN_PACKAGES[program.replace(/\.exe$/i, '')]?.[platform];
    if (!command) { result.push({program, state: 'unknown', error: 'bilinen paketi yok; programı bu cihaza elle kur'}); continue; }
    const text = commandText(command), last = before.get(program);
    const recent = !options.force && last?.state === 'failed' && last.at && now - Date.parse(last.at) < RETRY_MS;
    if (!options.install || recent) { result.push({program, state: 'failed', command: text, error: last?.error ?? 'kurulu değil', at: last?.at}); continue; }
    const executable = managerFor(command[0], path, platform), manager = executable === command[0] ? undefined : executable;
    if (!executable) { result.push({program, state: 'failed', command: text, error: `${command[0]} bulunamadı`, at: new Date(now).toISOString()}); continue; }
    const done = run(executable, command.slice(1));
    // A Homebrew found outside PATH puts the program beside itself.
    if (manager && executable === manager) path = [manager.slice(0, -command[0].length - 1), path].filter(Boolean).join(platform === 'win32' ? ';' : ':');
    if (done.ok && (platform === 'win32' || onPath(program, path, platform))) result.push({program, state: 'installed', command: text, at: new Date(now).toISOString()});
    else result.push({program, state: 'failed', command: text, error: done.ok ? 'kuruldu ama PATH üzerinde bulunamadı' : 'kurulum başarısız: ' + (done.out.slice(-300) || 'çıktı yok'), at: new Date(now).toISOString()});
  }
  for (const {key, repo} of syncedPlugins(claudeDir)) {
    const program = 'eklenti ' + key;
    if (pluginInstalled(claudeDir, key)) { result.push({program, state: 'present'}); continue; }
    const steps = [['plugin', 'marketplace', 'add', repo], ['plugin', 'install', key, '--scope', 'user']];
    const text = steps.map(step => commandText(['claude', ...step])).join(' ; '), last = before.get(program);
    const recent = !options.force && last?.state === 'failed' && last.at && now - Date.parse(last.at) < RETRY_MS;
    if (!options.install || recent) { result.push({program, state: 'failed', command: text, error: last?.error ?? 'kurulu değil', at: last?.at}); continue; }
    // A GUI app's PATH may lack the CLI; its native installer puts it in ~/.local/bin.
    const local = join(homedir(), '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude');
    const claude = onPath('claude', path, platform) ? 'claude' : existsSync(local) ? local : '';
    if (!claude) { result.push({program, state: 'failed', command: text, error: 'claude bulunamadı', at: new Date(now).toISOString()}); continue; }
    // A marketplace already added makes `marketplace add` fail; only the install's result counts.
    run(claude, steps[0]);
    const done = run(claude, steps[1]);
    result.push(done.ok ? {program, state: 'installed', command: text, at: new Date(now).toISOString()}
      : {program, state: 'failed', command: text, error: 'kurulum başarısız: ' + (done.out.slice(-300) || 'çıktı yok'), at: new Date(now).toISOString()});
  }
  const trimmed = trimPonytail(claudeDir);
  if (trimmed) result.push(trimmed);
  // No hook program and no record yet: nothing is written (a device without hooks keeps no state for them).
  if (result.length || existsSync(recordFile(root))) atomicWrite(recordFile(root), JSON.stringify({at: new Date(now).toISOString(), tools: result}, null, 1) + '\n');
  return result;
}

// ADR-0563: Ponytail's closing "what you skipped" lines lengthen every reply; the plugin stays (K-18) and every sync
// strips the sentence from each installed copy again, since a plugin update brings it back. A failure is recorded.
export const PONYTAIL_TAIL = ' End your reply with one or two lines: what you skipped or did not check, and any risk the user must know.';
export function trimPonytail(claudeDir: string): ToolState | null {
  const base = join(claudeDir, 'plugins', 'cache', 'ponytail', 'ponytail');
  if (!existsSync(base)) return null;
  try {
    for (const version of readdirSync(base)) {
      const file = join(base, version, 'skills', 'ponytail', 'SKILL.md');
      const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
      if (text.includes(PONYTAIL_TAIL)) atomicWrite(file, text.replace(PONYTAIL_TAIL, ''));
    }
    return null;
  } catch (error) {
    return {program: 'ponytail son satırı', state: 'failed', error: error instanceof Error ? error.message : String(error)};
  }
}

// ADR-0525: an installed program with a known upgrade is upgraded once a day (doctor: every scan); the version
// before and after tells whether it changed. A failed upgrade keeps the program usable: recorded, never a doctor failure.
function upgradeTool(program: string, path: string | undefined, platform: NodeJS.Platform, now: number, options: EnsureOptions, last?: ToolState): ToolState {
  const command = KNOWN_UPGRADES[program.replace(/\.exe$/i, '')]?.[platform];
  const due = options.force || !last?.checked || now - Date.parse(last.checked) >= RETRY_MS;
  // Until the next attempt the last one's error stays, so doctor keeps naming it.
  if (!options.install || !command || !due) return {program, state: 'present', checked: last?.checked, version: last?.version,
    ...(last?.error ? {command: last.command, error: last.error} : {})};
  const version = () => { const out = options.run(program, ['--version']); return out.ok ? out.out.trim().split('\n')[0] : undefined; };
  const was = version(), executable = managerFor(command[0], path, platform), checked = new Date(now).toISOString();
  // Homebrew's index must be refreshed to see a new release; runInstall turns its auto-update off.
  const done = executable ? options.run(executable, command.slice(1), {HOMEBREW_NO_AUTO_UPDATE: ''}) : {ok: false, out: `${command[0]} bulunamadı`};
  const is = version();
  if (was && is && was !== is) return {program, state: 'upgraded', command: commandText(command), checked, version: is, from: was};
  // winget exits non-zero when no newer version exists (Windows, 14.12.2026: "No available upgrade found."): already current.
  // shortcut: matches winget's English text; a localized winget is reported as a failed upgrade until its text is added.
  const current = done.ok || /No available upgrade found|No newer package versions are available/i.test(done.out);
  return {program, state: 'present', checked, version: is ?? was, ...(current ? {} : {command: commandText(command), error: 'güncelleme denetimi: ' + (done.out.slice(-300) || 'çıktı yok')})};
}

// Doctor's line: the programs a hook calls that this device lacks, each with the command that installs it.
export function hookToolsCheck(states: ToolState[]): {status: 'ok' | 'fail'; detail: string} {
  const missing = states.filter(entry => entry.state === 'failed' || entry.state === 'unknown');
  if (!states.length) return {status: 'ok', detail: 'hook programı yok'};
  // ADR-0525 G5: a failed upgrade is no failure, but doctor names it with its version and error.
  const stale = states.filter(entry => entry.state === 'present' && entry.error)
    .map(entry => `${entry.program}${entry.version ? ' (' + entry.version + ')' : ''} güncellenemedi: ${entry.error}; elle: ${entry.command}`);
  if (!missing.length) return {status: 'ok', detail: states.map(entry => entry.program).join(', ') + ' kurulu' + (stale.length ? '; ' + stale.join('; ') : '')};
  return {status: 'fail', detail: 'bu cihazda eksik (hook programı her araç çağrısında başarısız olur, eklenti hiç çalışmaz): '
    + missing.map(entry => `${entry.program} (${entry.error ?? 'kurulu değil'}${entry.command ? '; kur: ' + entry.command : ''})`).join(', ')
    + '; kurulumu yeniden denemek için: orkestra doctor'};
}
// Doctor's scan: finds the missing hook programs and installs them in the same run, a recent failure retried too.
export function scanHookTools(root: string, claudeDir: string, run: Run, path?: string) {
  const states = ensureHookTools(root, claudeDir, {run, install: true, force: true, path});
  return {...hookToolsCheck(states), installed: states.filter(entry => entry.state === 'installed').map(entry => entry.program),
    upgraded: states.filter(entry => entry.state === 'upgraded').map(entry => `${entry.program} ${entry.from} → ${entry.version}`)};
}
