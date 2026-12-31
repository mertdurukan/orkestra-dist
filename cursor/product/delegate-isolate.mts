// External subagent isolation (ADR-0477): a writing run works in a detached git worktree of its own, never in
// the user's checkout. Orkestra hooks do not run inside Codex or Antigravity, so the gates hold at the border:
// the run's diff is read, checked (protected paths, secrets, the task's paths, the done check) and only then
// applied to the workspace. The worktree starts from the workspace as it is: HEAD, its uncommitted changes and
// its untracked files that git does not ignore (an ignored `.env` never enters it).
import {type ChildProcess, spawn, spawnSync} from 'node:child_process';
import {cpSync, existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

const git = (cwd: string, args: string[], input?: string) =>
  spawnSync('git', args, {cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, ...(input !== undefined ? {input} : {})});
const ok = (result: ReturnType<typeof git>, what: string) => {
  if (result.status !== 0) throw new Error(what + ': ' + (result.stderr || result.error?.message || 'exit ' + result.status).trim().slice(0, 400));
  return result.stdout;
};

// Dependency folders are linked, not copied, so the agent and the done check can run the tests; only folders
// git ignores, so they never enter the diff.
export const LINKED = ['node_modules', '.venv', 'venv'];

export type Isolation = {repo: string; dir: string; workdir: string; base: string; links: string[]};

export function isolate(workspace: string, dir: string): Isolation | null {
  const top = git(workspace, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return null;
  const repo = resolve(top.stdout.trim()), prefix = git(workspace, ['rev-parse', '--show-prefix']).stdout.trim();
  if (git(repo, ['rev-parse', '--verify', '-q', 'HEAD']).status !== 0) return null;
  mkdirSync(dirname(dir), {recursive: true});
  ok(git(repo, ['worktree', 'add', '--detach', '-q', dir, 'HEAD']), 'git worktree add');
  const iso: Isolation = {repo, dir, workdir: prefix ? join(dir, prefix) : dir, base: '', links: []};
  try {
    const dirty = ok(git(repo, ['diff', 'HEAD', '--binary']), 'git diff');
    if (dirty.trim()) ok(git(dir, ['apply', '--binary', '--whitespace=nowarn', '-'], dirty), 'git apply (uncommitted changes)');
    const untracked = ok(git(repo, ['ls-files', '--others', '--exclude-standard', '-z']), 'git ls-files').split('\0').filter(Boolean);
    for (const path of untracked) {
      const target = join(dir, path);
      mkdirSync(dirname(target), {recursive: true});
      // A link stays a link: followed, it would bring an ignored file's content (a `.env`) into the agent's tree.
      try { cpSync(join(repo, path), target, {verbatimSymlinks: true}); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; /* a file gone meanwhile */ }
    }
    for (const name of LINKED) {
      const source = join(repo, name), link = join(dir, name);
      if (!existsSync(source) || existsSync(link) || git(repo, ['check-ignore', '-q', name]).status !== 0) continue;
      symlinkSync(source, link, 'junction');
      iso.links.push(link);
    }
    iso.base = snapshotTree(dir);
    return iso;
  } catch (error) { cleanup(iso); throw error; }
}

// The worktree's files as a tree object: `git add -A` into the worktree's own index, then `write-tree`.
function snapshotTree(dir: string) {
  ok(git(dir, ['add', '-A']), 'git add');
  return ok(git(dir, ['write-tree']), 'git write-tree').trim();
}

// The next provider starts from the files the run was given, not from a failed provider's half-done edits.
export function reset(iso: Isolation) {
  ok(git(iso.dir, ['read-tree', '--reset', '-u', iso.base]), 'git read-tree');
  ok(git(iso.dir, ['clean', '-fdq']), 'git clean');
}

export type FileChange = {path: string; added: number | null; removed: number | null};
export function collect(iso: Isolation): {patch: string; files: FileChange[]} {
  const after = snapshotTree(iso.dir);
  const patch = ok(git(iso.dir, ['diff', '--binary', iso.base, after]), 'git diff');
  const files = ok(git(iso.dir, ['diff', '--numstat', '-z', '--no-renames', iso.base, after]), 'git diff --numstat').split('\0').filter(Boolean)
    .map(line => { const [added, removed, ...path] = line.split('\t'); return {path: path.join('\t'), added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed)}; });
  return {patch, files};
}

export function apply(repo: string, patch: string) {
  if (!patch.trim()) return {ok: true, error: ''};
  const result = git(repo, ['apply', '--binary', '--whitespace=nowarn', '-'], patch);
  return {ok: result.status === 0, error: result.status === 0 ? '' : (result.stderr || 'git apply failed').trim().slice(0, 600)};
}

export function cleanup(iso: Isolation) {
  // Links first: a recursive removal must never reach the user's dependency folders.
  for (const link of iso.links) { try { if (lstatSync(link).isSymbolicLink()) rmSync(link); } catch { /* already gone */ } }
  if (git(iso.repo, ['worktree', 'remove', '--force', iso.dir]).status !== 0) {
    try { rmSync(iso.dir, {recursive: true, force: true}); } catch { /* a locked file; prune still forgets it */ }
    git(iso.repo, ['worktree', 'prune']);
  }
}

// ---- the border gates ----

// Files that steer agents, CI or credentials: a run touches them only when the task giver allows the path.
export const PROTECTED = /^(?:\.github\/|\.gitlab-ci|\.claude\/|\.codex\/|\.gemini\/|\.cursor\/|\.agents?\/|\.orkestra\/|\.vscode\/|\.husky\/|\.githooks\/)|(?:^|\/)(?:CLAUDE|AGENTS|GEMINI)\.md$|(?:^|\/)\.env(?:\.|$)|(?:^|\/)(?:id_rsa|id_ed25519)|\.(?:pem|key|p12|pfx)$|(?:^|\/)\.(?:npmrc|pypirc|netrc|gitconfig)$/i;
// Credential shapes in an added line.
export const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b|\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bxox[abposr]-[A-Za-z0-9-]{20,}\b|\bglpat-[A-Za-z0-9_-]{20,}\b/;

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
const under = (path: string, roots: string[]) => roots.some(root => root === '' || path === root || path.startsWith(root + '/'));

// Violations of the border: a protected path not allowed, a path outside the task's paths, a secret in an added line.
export function gate(patch: string, files: FileChange[], options: {paths?: string[]; allow?: string[]} = {}) {
  const violations: string[] = [];
  const allow = (options.allow ?? []).map(norm), paths = options.paths?.length ? options.paths.map(norm) : null;
  for (const {path} of files) {
    if (PROTECTED.test(path) && !under(path, allow)) violations.push('protected path: ' + path);
    else if (paths && !under(path, paths)) violations.push('outside --paths: ' + path);
  }
  let file = '';
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++ ')) { file = line.slice(6); continue; }
    if (line.startsWith('+') && SECRET.test(line)) { violations.push('secret-shaped text added in ' + file); }
  }
  return [...new Set(violations)];
}

// ---- the environment of what the run executes ----

const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY|SIGNING_?KEY|ACCESS_?KEY|SESSION_?KEY|AUTH/i;
// Each CLI keeps its own sign-in variables; every other secret-named variable stays with the user.
const OWN: Record<string, RegExp> = {gpt: /^(?:CODEX_|OPENAI_)/i, gemini: /^(?:GEMINI_|GOOGLE_|ANTIGRAVITY_|AGY_)/i, cursor: /^(?:CURSOR_|GROK_BUILD_)/i, claude: /^(?:ANTHROPIC_|CLAUDE_)/i, check: /^$/};
export function childEnv(who: 'gpt' | 'gemini' | 'cursor' | 'claude' | 'check', env: NodeJS.ProcessEnv = process.env) {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!SECRET_NAME.test(name) || OWN[who].test(name)) out[name] = value;
  // agy's own updater starts `agy --version` in a new console: a terminal window flashed on the screen
  // (live 05.12.2026). Orkestra's agy calls run without it; the user's own agy still updates itself.
  if (who === 'gemini') out.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  // Cursor runs Claude Code's hooks too, wrapped in PowerShell, but hands them to bash when Git Bash's MSYSTEM
  // or SHELL is set: from Git Bash every tool call failed on the parse error. Without both it uses PowerShell
  // (bisected live 11.12.2026: MSYSTEM alone breaks it; the Git Bash env without MSYSTEM still did).
  if (who === 'cursor' && process.platform === 'win32') for (const name of Object.keys(out)) if (/^(?:SHELL|MSYSTEM)$/i.test(name)) delete out[name];
  return out;
}

// ---- the done check, run by Orkestra, never taken from the agent's word ----

// ADR-0604: at the time limit everything the command started ends too, and its pipes are closed: a program it had
// started kept them open, `close` never came and the run hung. Not a process group of its own: an interrupt of the
// caller must keep reaching the command.
export function stopTree(child: ChildProcess) {
  const children = new Map<number, number[]>(), all = [child.pid!];
  if (process.platform !== 'win32') for (const line of (spawnSync('ps', ['-Ao', 'pid=,ppid='], {encoding: 'utf8', timeout: 10_000}).stdout ?? '').split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid) children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  for (let at = 0; at < all.length; at++) all.push(...(children.get(all[at]) ?? []));
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) setTimeout(() => {
    for (const pid of all.slice(1)) try { process.kill(pid, signal); } catch { /* gone */ }
    child.kill(signal);
    if (signal === 'SIGKILL') { child.stdout?.destroy(); child.stderr?.destroy(); }
  }, signal === 'SIGTERM' ? 0 : STOP_GRACE_MS);
}
const STOP_GRACE_MS = 2000;
export const CHECK_TIMEOUT_MS = 15 * 60_000, CHECK_TAIL = 2000;
export type Check = {command: string; ok: boolean; exit: number | null; seconds: number; tail: string};
export function runCheck(command: string, cwd: string, timeout = CHECK_TIMEOUT_MS): Promise<Check> {
  const t0 = Date.now();
  return new Promise(done => {
    let output = '';
    const child = spawn(command, {cwd, shell: true, windowsHide: true, env: childEnv('check'), stdio: ['ignore', 'pipe', 'pipe']});
    const keep = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-64 * 1024); };
    const timer = setTimeout(() => { stopTree(child); output += '\ntimed out after ' + Math.round(timeout / 1000) + ' s'; }, timeout);
    child.stdout.on('data', keep); child.stderr.on('data', keep);
    const finish = (exit: number | null) => { clearTimeout(timer); done({command, ok: exit === 0, exit, seconds: Math.round((Date.now() - t0) / 100) / 10, tail: output.trim().slice(-CHECK_TAIL)}); };
    child.on('error', error => { output += '\n' + error.message; finish(null); });
    child.on('close', finish);
  });
}

// A run's record: the full answer, the patch, the check output and the review, read only when needed.
export function keep(dir: string, files: Record<string, string>) {
  mkdirSync(dir, {recursive: true});
  for (const [name, text] of Object.entries(files)) if (text) writeFileSync(join(dir, name), text);
}
