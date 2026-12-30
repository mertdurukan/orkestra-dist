// Successor chat (ADR-0374). An interactive handoff commits the working tree, opens the successor
// chat on the user's surface and archives the old one where the platform allows it. No model call is
// involved: every step is a process, a URL or a local HTTP call made by the hook itself.
//
// Surface                     | successor                                    | old chat
// Claude Code CLI             | new terminal window: `claude -n NAME PROMPT` | locked by the hook
// Claude Code desktop app     | the orkestra mod starts a session            | the mod archives it
// Cursor                      | prompt deeplink (pre-filled; Cursor never    | locked by the hook
//                             | runs a deeplink by itself, the user sends)   |
// Antigravity                 | ConversationService.CreateConversation       | UpdateConversation archived
//                             | (the prompt is submitted at creation)        |
import {neutral} from './ai-izi.mts';
import {existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {join, resolve, sep} from 'node:path';
import {realPath} from './fsutil.mts';
import {homedir} from 'node:os';
import {spawn, spawnSync} from 'node:child_process';

type Bag = Record<string, any>;
const git = (workspace: string, args: string[]) =>
  spawnSync('git', args, {cwd: workspace, encoding: 'utf8', windowsHide: true, timeout: 30000});

// ---- commit ------------------------------------------------------------------------------------
// The successor may start in another worktree and the old chat may be archived with its worktree:
// whatever is not committed would be lost. `failed` stops the archive (the successor still opens).
export type CommitResult = {state: 'none' | 'clean' | 'committed' | 'failed'; head?: string; branch?: string; error?: string; skipped?: string[]};
// ADR-0515: `git add -A` took every untracked file, a `.env` or a private key too, into a commit that may be pushed.
// A new file whose name marks it as a secret is taken back out of the index; it stays in the folder, uncommitted.
// Only the name decides: a content scan would also hold back test files with fake keys, and their work would be lost.
// ADR-0603: git names the files from the repository's root, so the removal does too: from a subfolder it found no file and
// the secret was committed. A scan or removal that fails throws, and the caller commits nothing.
export const SECRET_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$|dist$)[^/]+)?|[^/]*\.(?:pem|key|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)|(?:credentials|secrets?)\.(?:json|env|ya?ml))$/i;
export function unstageSecrets(workspace: string, env?: Bag): string[] {
  const options = {cwd: workspace, encoding: 'utf8' as const, windowsHide: true, timeout: 30000, ...(env ? {env} : {})};
  const added = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=A', '-z'], options);
  if (added.status !== 0) throw new Error('secret scan failed: ' + (added.stderr || added.error?.message || 'git diff').trim().slice(0, 200));
  const secret = added.stdout.split('\0').filter(name => name && SECRET_FILE.test(name));
  if (!secret.length) return secret;
  const removed = spawnSync('git', ['rm', '--cached', '-q', '--', ...secret.map(name => ':(top,literal)' + name)], options);
  if (removed.status !== 0) throw new Error('secret file stays staged: ' + (removed.stderr || removed.error?.message || 'git rm').trim().slice(0, 200));
  return secret;
}
// `git add -A` marks a conflict as resolved with its markers in the file (ADR-0603).
export const unmerged = (workspace: string) => !!git(workspace, ['ls-files', '--unmerged']).stdout?.trim();
export function commitWorkspace(workspace: string, label: string): CommitResult {
  const inside = git(workspace, ['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') return {state: 'none'};
  const branchOf = () => git(workspace, ['branch', '--show-current']).stdout?.trim() || undefined;
  const headOf = () => git(workspace, ['rev-parse', '--short', 'HEAD']).stdout?.trim() || undefined;
  const status = git(workspace, ['status', '--porcelain']);
  if (status.status !== 0) return {state: 'failed', error: (status.stderr || 'git status').trim().slice(0, 300)};
  if (!status.stdout.trim()) return {state: 'clean', head: headOf(), branch: branchOf()};
  if (unmerged(workspace)) return {state: 'failed', branch: branchOf(), error: 'unresolved merge conflict'};
  const add = git(workspace, ['add', '-A']);
  if (add.status !== 0) return {state: 'failed', branch: branchOf(), error: (add.stderr || 'git add').trim().slice(0, 300)};
  let skipped: string[];
  try { skipped = unstageSecrets(workspace); } catch (error) { return {state: 'failed', branch: branchOf(), error: (error as Error).message}; }
  if (git(workspace, ['diff', '--cached', '--quiet']).status === 0) return {state: 'clean', head: headOf(), branch: branchOf(), ...(skipped.length ? {skipped} : {})};
  const commit = git(workspace, ['commit', '-m', `Devir öncesi otomatik commit (${neutral(label)})`,
    '-m', 'Bağlam devrinde commit edilmemiş değişiklikler yeni sohbete taşınsın diye orkestra tarafından yazıldı (ADR-0374).']);
  if (commit.status !== 0) return {state: 'failed', branch: branchOf(), error: ((commit.stderr || '') + (commit.stdout || '')).trim().slice(0, 300)};
  return {state: 'committed', head: headOf(), branch: branchOf(), ...(skipped.length ? {skipped} : {})};
}

// ---- opening ----------------------------------------------------------------------------------
// opened: the successor runs (its prompt was sent); prefilled: open with the prompt typed in, the user
// sends it; requested: the desktop mod opens it; manual: nothing could be opened, the paste text stays.
export type OpenState = 'opened' | 'prefilled' | 'requested' | 'manual';
// fix: the one command that makes the next handoff open by itself (shown to the user with the paste text).
export type OpenResult = {state: OpenState; archived: boolean; error?: string; fix?: string};
export type OpenInput = {platform: string; entry?: string; session: string; key: string; name: string;
  prompt: string; workspace: string; root: string; archive: boolean; branch?: string; model?: string; env?: Bag;
  // The handoff record: the desktop mod reads the successor's key from it after a card start.
  record?: string};
export type Open = (input: OpenInput) => OpenResult;
export const noOpen: Open = () => ({state: 'manual', archived: false});

// One line: a terminal argument, a URL and a chat box all take it. The marker stays first.
export const launchPrompt = (prompt: string) => prompt.split('\n').map(line => line.trim()).filter(Boolean).join(' · ');
// Names reach a shell or a window title: letters, digits and a few separators only.
const safeName = (name: string) => name.replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 60) || 'devir';
const psQuote = (text: string) => "'" + text.replace(/'/g, "''") + "'";
const shQuote = (text: string) => "'" + text.replace(/'/g, `'\\''`) + "'";

function detached(command: string, args: string[], options: Bag = {}) {
  try {
    const child = spawn(command, args, {detached: true, stdio: 'ignore', ...options});
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}
// Claude Code CLI: a new terminal window in the workspace. Windows: PowerShell with an encoded
// command, so the Turkish marker and the quotes survive (cmd.exe would read them in its code page).
export function terminalLaunch(input: Pick<OpenInput, 'name' | 'prompt' | 'workspace'>, platform = process.platform): [string, string[], Bag] {
  const name = safeName(input.name), prompt = launchPrompt(input.prompt);
  if (platform === 'win32') {
    const script = `$Host.UI.RawUI.WindowTitle = ${psQuote(name)}; Set-Location -LiteralPath ${psQuote(input.workspace)}; claude -n ${psQuote(name)} ${psQuote(prompt)}`;
    return ['powershell.exe', ['-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {windowsHide: false}];
  }
  const line = `cd ${shQuote(input.workspace)} && claude -n ${shQuote(name)} ${shQuote(prompt)}`;
  if (platform === 'darwin')
    return ['osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(line)}`, '-e', 'tell application "Terminal" to activate'], {}];
  return ['x-terminal-emulator', ['-e', 'bash', '-lc', line + '; exec bash'], {}];
}
export const cursorLink = (prompt: string) => 'cursor://anysphere.cursor-deeplink/prompt?text=' + encodeURIComponent(launchPrompt(prompt));
function openUrl(url: string) {
  if (process.platform === 'win32') return detached('rundll32.exe', ['url.dll,FileProtocolHandler', url], {windowsHide: true});
  return detached(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
}
// The desktop app is reached through the orkestra mod (platforms/claude-desktop-mod): the hook leaves
// a request named by the session id; the mod starts the successor session and archives this one.
export const desktopRequests = (root: string) => join(root, 'state', 'launch', 'claude-code');
export const requestFile = (root: string, session: string) => join(desktopRequests(root), session.replace(/[^\w.-]/g, '_') + '.json');
export function requestDesktop(input: OpenInput) {
  mkdirSync(desktopRequests(input.root), {recursive: true});
  const file = requestFile(input.root, input.session);
  writeFileSync(file, JSON.stringify({session: input.session, key: input.key, name: input.name, prompt: launchPrompt(input.prompt),
    workspace: input.workspace, branch: input.branch ?? null, archive: input.archive, at: new Date().toISOString(),
    ...(input.record ? {record: input.record} : {})}, null, 2));
  return file;
}

// The request is read only by the orkestra-devir mod. Before ADR-0457 made it a dependency of
// `orkestra@orkestra`, a request without the mod sat unread while the user was told the chat goes on
// (report 01.12.2026, Orkestra 1.1.0); a mod removed or disabled by hand does the same. So the hook
// checks Claude Code's own plugin records before it writes one (ADR-0457).
// installed_plugins.json lists the installs; enabledPlugins in user < project < local settings turns
// them on or off (unset counts as on, as `claude plugin list` shows it).
export const DESKTOP_MOD = 'orkestra-devir';
export const claudeDir = (env: Bag = process.env) => env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const readJson = (file: string): any => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const within = (folder: string, project: string) => {
  const inside = (f: string, p: string) => { const a = f.toLowerCase(), b = p.toLowerCase(); return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep); };
  return inside(resolve(folder), resolve(project)) || inside(realPath(folder), realPath(project));   // through a symlink (ADR-0507)
};
export type ModState = {state: 'ready' | 'missing' | 'disabled'; key: string; install: string};
export function desktopMod(workspace: string, dir: string): ModState {
  const plugins = readJson(join(dir, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  const usable = (key: string) => (Array.isArray(plugins[key]) ? plugins[key] : []).filter((e: any) =>
    e?.scope === 'user' || (typeof e?.projectPath === 'string' && within(workspace, e.projectPath)));
  // The mod goes where orkestra itself went: a project install gets a project install.
  const core = Object.keys(plugins).find(key => key.split('@')[0] === 'orkestra' && usable(key).length);
  const marketplace = core?.split('@')[1] ?? 'orkestra';
  const scope = core ? usable(core)[0].scope : 'user';
  const fallback = `${DESKTOP_MOD}@${marketplace}`;
  const install = `claude plugin install ${fallback}` + (scope && scope !== 'user' ? ` --scope ${scope}` : '');
  const key = Object.keys(plugins).find(name => name.split('@')[0] === DESKTOP_MOD && usable(name).length);
  if (!key) return {state: 'missing', key: fallback, install};
  const projects = [workspace, ...usable(key).map((e: any) => e.projectPath).filter(Boolean)];
  const layers = [join(dir, 'settings.json'), ...projects.flatMap(p => [join(p, '.claude', 'settings.json'), join(p, '.claude', 'settings.local.json')])];
  let enabled: unknown;
  for (const file of layers) { const value = readJson(file)?.enabledPlugins?.[key]; if (value !== undefined) enabled = value; }
  return enabled === false ? {state: 'disabled', key, install: `claude plugin enable ${key}`} : {state: 'ready', key, install};
}

// ---- Antigravity ConversationService ------------------------------------------------------------
// The language server's address and CSRF token: the environment the IDE gives its processes, else the
// daemon files it writes (`~/.gemini/antigravity/daemon/hub_<port>.json`). Stale files answer no call.
export function antigravityServers(env: Bag = process.env, home = homedir()): {address: string; token: string}[] {
  const found: {address: string; token: string}[] = [];
  const seen = new Set<string>();
  const add = (address: string, token: string) => { if (!seen.has(address)) { seen.add(address); found.push({address, token}); } };
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) add(String(env.ANTIGRAVITY_LS_ADDRESS), String(env.ANTIGRAVITY_CSRF_TOKEN));
  const directory = join(home, '.gemini', 'antigravity', 'daemon');
  if (!existsSync(directory)) return found;
  // Newest hub file first: stale daemon files from earlier sessions accumulate and would otherwise stall the 30s timeout.
  const files = readdirSync(directory).filter(name => /^hub_\d+\.json$/.test(name)).map(name => {
    const path = join(directory, name);
    try { return {path, mtime: statSync(path).mtimeMs}; } catch { return null; }
  }).filter((item): item is {path: string; mtime: number} => item !== null).sort((a, b) => b.mtime - a.mtime);
  for (const {path} of files) {
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'));
      if (Number.isInteger(data?.httpPort) && typeof data.csrfToken === 'string') add('127.0.0.1:' + data.httpPort, data.csrfToken);
    } catch { /* a file being rewritten */ }
  }
  return found;
}
// Runs the calls in a child Node (the hook is synchronous); the token travels on stdin, never argv.
// The server that knows the conversation creates the successor in the same project and environment.
const ANTIGRAVITY_SCRIPT = `
let input = ''; process.stdin.on('data', d => input += d).on('end', async () => {
  const {servers, conversation, title, prompt, model, archive} = JSON.parse(input);
  const out = {opened: false, archived: false, error: ''};
  // fetch says only 'fetch failed'; the reason (ECONNREFUSED, a timeout) is in error.cause.
  const reason = error => String(error.message || error) + (error.cause ? ' (' + (error.cause.code || error.cause.message || error.cause) + ')' : '');
  for (const server of servers) {
    const call = async (method, body) => {
      const response = await fetch('http://' + server.address + '/product.v1.ConversationService/' + method, {method: 'POST',
        headers: {'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': server.token},
        body: JSON.stringify(body), signal: AbortSignal.timeout(8000)});
      const text = await response.text();
      if (!response.ok) throw new Error(method + ' ' + response.status + ' ' + text.slice(0, 200));
      return text ? JSON.parse(text) : {};
    };
    let current;
    // Antigravity 2.35 answers GetConversation with the conversation itself ({id, metadata, ...}, live
    // 27.11.2026); CreateConversation wraps it in {conversation}. Both shapes are read.
    try { const got = await call('GetConversation', {conversationId: conversation}); current = got.conversation ?? (got.id ? got : null); }
    // The first error stays: later servers are old daemon files whose refusals hid the real one.
    catch (error) { out.error = out.error || (server.address + ': ' + reason(error)); continue; }
    if (!current) continue;
    try {
      const body = {title, tags: ['orkestra-devir'], prompt: [{text: prompt}]};
      if (current.metadata?.projectId) body.projectId = current.metadata.projectId;
      if (current.metadata?.environmentId) body.environmentId = current.metadata.environmentId;
      // The hook's model name may not be one the server takes: without it the server's default is used.
      if (model) { try { await call('CreateConversation', {...body, model}); } catch { await call('CreateConversation', body); } }
      else await call('CreateConversation', body);
      out.opened = true;
      if (archive) { await call('UpdateConversation', {conversationId: conversation, annotations: {archived: true}}); out.archived = true; }
    } catch (error) { out.error = reason(error); }
    break;
  }
  process.stdout.write(JSON.stringify(out));
});`;
export function antigravityOpen(input: OpenInput): OpenResult {
  const servers = antigravityServers(input.env);
  if (!servers.length) return {state: 'manual', archived: false, error: 'Antigravity sunucusu bulunamadı'};
  const run = spawnSync(process.execPath, ['-e', ANTIGRAVITY_SCRIPT], {encoding: 'utf8', windowsHide: true, timeout: 30000,
    input: JSON.stringify({servers, conversation: input.session, title: input.name, prompt: launchPrompt(input.prompt),
      model: input.model, archive: input.archive})});
  try {
    const out = JSON.parse(run.stdout || '{}');
    return {state: out.opened ? 'opened' : 'manual', archived: !!out.archived, error: out.error || undefined};
  } catch { return {state: 'manual', archived: false, error: (run.stderr || 'antigravity').slice(0, 300)}; }
}

// ---- dispatch ---------------------------------------------------------------------------------
export const openSuccessor: Open = input => {
  if (input.platform === 'antigravity') return antigravityOpen(input);
  if (input.platform === 'cursor') return {state: openUrl(cursorLink(input.prompt)) ? 'prefilled' : 'manual', archived: false};
  if (input.platform !== 'claude-code') return {state: 'manual', archived: false};
  if (input.entry === 'claude-desktop') {
    const mod = desktopMod(input.workspace, claudeDir(input.env));
    if (mod.state !== 'ready') return {state: 'manual', archived: false, error: `${mod.key} ${mod.state === 'missing' ? 'kurulu değil' : 'kapalı'}`, fix: mod.install};
    requestDesktop(input);
    return {state: 'requested', archived: false};
  }
  if (input.entry === 'cli') return {state: detached(...terminalLaunch(input)) ? 'opened' : 'manual', archived: false};
  // The VS Code extension and unknown entries: no way to open a chat from outside yet.
  return {state: 'manual', archived: false};
};
