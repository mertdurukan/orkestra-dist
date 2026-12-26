// ADR-0544: no AI tool name or attribution reaches a place others see (K-28, 15.12.2026: a PR opened from a
// `claude/…` branch). Two halves:
// 1. The git hook (`node entry.mjs ai-izi.mts`, wired globally as config hook `hook.ai-izi`, git >= 2.54): commit-msg
//    refuses an attribution line; pre-push refuses a NEW remote branch with an AI name segment and attribution lines
//    in the commits it publishes. A branch already on the remote keeps working; `--no-verify` skips it once.
// 2. aiGuard: writes and checks that hook, Claude Code's `attribution` (empty commit and PR text) and the Cursor CLI's
//    `attribution` switches. Session start (Claude Code) and the Cursor prompt hook apply it; doctor checks it.
// Claude desktop's branch prefix is an account setting with no file behind it; the pre-push refusal is its boundary.
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMain, renameWithRetry} from './fsutil.mts';
import {stableNode} from './location.mts';

const AI = '(claude|anthropic|cursor|copilot|codex|openai|chatgpt|gpt|gemini)';
// Attribution lines only: a commit about CLAUDE.md or AGENTS.md is still allowed. The prose form ("Prepared with an
// AI coding agent (Claude)") counts at a line's start; a disclosure without a tool name passes (ADR-0582).
const ATTRIBUTION = new RegExp(`^\\s*(co-authored-by|signed-off-by|assisted-by|generated-by)\\s*:.*${AI}.*`
  + `|generated (with|by) .*${AI}|\\u{1F916}`
  + `|^\\W*(prepared|written|authored|created|made|built|developed|assisted) (with|by|using) .*\\b${AI}\\b|^\\W*agent: .*\\b${AI}\\b`, 'imu');
const BRANCH = new RegExp(`(^|[/_.-])${AI}([/_.-]|$)`, 'i');
export const attribution = (text: string) => text.match(ATTRIBUTION)?.[0].trim() ?? null;
export const aiBranch = (name: string) => BRANCH.test(name);
// A chat's label without AI names, for the branch and commit text Orkestra writes itself (ADR-0582).
export const neutral = (label: string) =>
  label.replace(new RegExp(`\\b${AI}\\b([ -]code\\b)?`, 'gi'), ' ').replace(/\s+/g, ' ').trim() || 'oturum';

const git = (args: string[], options: {cwd?: string; env?: NodeJS.ProcessEnv; input?: string} = {}) => {
  const r = spawnSync('git', args, {encoding: 'utf8', windowsHide: true, ...options});
  return {ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || (r.error?.message ?? '')};
};

// pre-push: stdin lines `<local ref> <local sha> <remote ref> <remote sha>`; returns the refusals.
export function prePush(remote: string, lines: string[], cwd?: string): string[] {
  const bad: string[] = [];
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4) continue;
    const [, local, remoteRef, remoteSha] = parts;
    const name = remoteRef.replace(/^refs\/(heads|tags)\//, '');
    if (/^0+$/.test(remoteSha) && !/^0+$/.test(local) && aiBranch(name))
      bad.push(`dal adı: ${name}; yeni adla gönder: git push ${remote} HEAD:refs/heads/feature/${name.split('/').pop()}`);
    if (/^0+$/.test(local)) continue;
    const log = git(['log', '--format=%h%x00%B%x01', local, '--not', `--remotes=${remote}`], {cwd});
    for (const entry of log.out.split('\x01')) {
      const at = entry.indexOf('\x00');
      if (at < 0) continue;
      const hit = attribution(entry.slice(at + 1));
      if (hit) bad.push(`commit ${entry.slice(0, at).trim()}: ${hit}`);
    }
  }
  return bad;
}

// ---- install and check ------------------------------------------------------------------------------
export const HOOK = 'ai-izi', EVENTS = ['commit-msg', 'pre-push'], MIN_GIT = [2, 54];
// The command git runs through sh, with the hook's arguments appended. A moved package skips the check until the
// next session start rewrites the command, rather than failing every commit.
export function hookCommand(packageRoot?: string, node = stableNode(process.execPath)) {
  const q = (text: string) => `'${text.replaceAll('\\', '/').replaceAll("'", `'\\''`)}'`;
  const entry = packageRoot && existsSync(join(packageRoot, 'entry.mjs')) ? join(packageRoot, 'entry.mjs') : null;
  const script = entry ? `"$E" ai-izi.mts` : '"$E"';
  return `N=${q(node)}; [ -x "$N" ] || N=node; E=${q(entry ?? fileURLToPath(import.meta.url))}; [ -f "$E" ] || exit 0; "$N" ${script}`;
}
export const gitVersion = (text: string) => (text.match(/(\d+)\.(\d+)/) ?? []).slice(1, 3).map(Number);
const older = ([a = 0, b = 0]: number[], [c, d]: number[]) => a < c || (a === c && b < d);

type Guard = {home: string; claudeDir: string; packageRoot?: string; apply?: boolean; env?: NodeJS.ProcessEnv};
// Returns what differs (`changes`; with apply, what was fixed), what could not be done (`problems`) and the files written.
export function aiGuard({home, claudeDir, packageRoot, apply = false, env}: Guard) {
  const changes: string[] = [], problems: string[] = [], written: string[] = [];
  const json = (file: string, label: string, fix: (settings: any) => boolean) => {
    try {
      const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('geçersiz JSON nesnesi');
      if (!fix(settings)) return;
      changes.push(label);
      if (!apply) return;
      mkdirSync(dirname(file), {recursive: true});
      const temporary = file + '.' + process.pid + '.tmp';
      writeFileSync(temporary, JSON.stringify(settings, null, 2) + '\n');
      renameWithRetry(temporary, file);
      written.push(file);
    } catch (error) { problems.push(`${file} okunamadı: ${(error as Error).message}`); }
  };
  json(join(claudeDir, 'settings.json'), 'Claude Code commit/PR atfı açık', s => {
    if (s.attribution?.commit === '' && s.attribution?.pr === '') return false;
    s.attribution = {...s.attribution, commit: '', pr: ''};
    return true;
  });
  // Only an installed Cursor CLI: its configuration file is not made for a user without it.
  const cursor = join(home, '.cursor', 'cli-config.json');
  if (existsSync(cursor)) json(cursor, 'Cursor CLI commit/PR atfı açık', s => {
    if (s.attribution?.attributeCommitsToAgent === false && s.attribution?.attributePRsToAgent === false) return false;
    s.attribution = {...s.attribution, attributeCommitsToAgent: false, attributePRsToAgent: false};
    return true;
  });

  const want = hookCommand(packageRoot);
  // A test run never touches the machine's own git configuration; its tests name their own file.
  const scope = env ?? process.env;
  if (scope.NODE_TEST_CONTEXT && !scope.GIT_CONFIG_GLOBAL) return {changes, problems, written};
  const now = git(['config', '--global', '--get-regexp', `^hook\\.${HOOK}\\.`], {env});
  const values = (key: string) => now.out.split('\n').filter(line => line.startsWith(`hook.${HOOK}.${key} `)).map(line => line.slice(`hook.${HOOK}.${key} `.length));
  const command = values('command'), events = values('event');
  const ours = command.length === 1 && command[0].includes('ai-izi.mts');
  const eventsOk = events.length === EVENTS.length && EVENTS.every(event => events.includes(event));
  if (ours && eventsOk && (!apply || command[0] === want)) return {changes, problems, written};
  const version = git(['version'], {env});
  if (!version.ok) { problems.push('git bulunamadı: ' + version.err); return {changes, problems, written}; }
  if (older(gitVersion(version.out), MIN_GIT)) {
    problems.push(`git ${gitVersion(version.out).join('.')} config hook çalıştırmıyor; dal adı ve atıf denetimi için git ${MIN_GIT.join('.')}+ kur`);
    return {changes, problems, written};
  }
  if (!ours || !eventsOk) changes.push(command.length ? `git ${HOOK} kancası farklı` : `git ${HOOK} kancası kurulu değil`);
  if (!apply) return {changes, problems, written};
  // The command first: an event without a command breaks every git hook.
  const set = git(['config', '--global', `hook.${HOOK}.command`, want], {env});
  if (!set.ok) { problems.push(`git ${HOOK} kancası yazılamadı: ${set.err}`); return {changes, problems, written}; }
  if (!eventsOk) {
    git(['config', '--global', '--unset-all', `hook.${HOOK}.event`], {env});
    for (const event of EVENTS) {
      const added = git(['config', '--global', '--add', `hook.${HOOK}.event`, event], {env});
      if (!added.ok) problems.push(`git ${HOOK} olayı yazılamadı (${event}): ${added.err}`);
    }
  }
  written.push('git config --global hook.' + HOOK);
  return {changes, problems, written};
}

// Git passes no hook name: commit-msg gets one path, pre-push gets <remote> <url> and the refs on stdin.
if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  let bad: string[] = [];
  if (args.length === 1) {
    const hit = attribution(readFileSync(args[0], 'utf8'));
    if (hit) bad = [`commit mesajında yapay zekâ atfı var, kaldır: ${hit}`];
  } else if (args.length === 2) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    bad = prePush(args[0], Buffer.concat(chunks).toString('utf8').split('\n')).map(line => 'push durduruldu, ' + line);
  }
  for (const line of bad) console.error('ai-izi: ' + line);
  process.exitCode = bad.length ? 1 : 0;
}
