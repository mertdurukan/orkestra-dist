// Per-project token saving (docs/token-deneyleri.md, experiment C): denying Skill, Agent and Task drops the
// skill and agent lists from every request (cache writes 15.2k -> 7.2k); a skill the user types as `/name`
// still runs. Written to the workspace's `.claude/settings.local.json` (personal, gitignored) and listed in
// `.worktreeinclude`, which copies it into each new Claude Code worktree. Dry run unless --apply.
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {renameWithRetry} from './fsutil.mts';

export const LEAN_DENY = ['Skill', 'Agent', 'Task'];
export const SETTINGS = '.claude/settings.local.json', INCLUDE = '.worktreeinclude';

export function atomicWrite(file: string, content: string) {
  mkdirSync(dirname(file), {recursive: true});
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, content, 'utf8');
  renameWithRetry(temp, file);
}

export function leanCommand(workspace: string, options: {action: string; apply?: boolean}) {
  const {action, apply = false} = options;
  const file = join(workspace, SETTINGS), include = join(workspace, INCLUDE);
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings file is not a JSON object: ' + file);
  const deny: string[] = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
  const on = LEAN_DENY.every(name => deny.includes(name));
  if (action === 'status') return {file, on};
  if (!['on', 'off'].includes(action)) throw new Error('lean status | lean on|off [--apply]');
  const next = action === 'on' ? [...deny, ...LEAN_DENY.filter(name => !deny.includes(name))] : deny.filter(name => !LEAN_DENY.includes(name));
  const lines = existsSync(include) ? readFileSync(include, 'utf8').split(/\r?\n/) : [];
  const writes: {file: string; content: string}[] = [
    {file, content: JSON.stringify({...settings, permissions: {...settings.permissions, deny: next}}, null, 2) + '\n'}];
  if (action === 'on' && !lines.includes(SETTINGS))
    writes.push({file: include, content: [...lines.filter(Boolean), SETTINGS].join('\n') + '\n'});
  if (apply) for (const item of writes) atomicWrite(item.file, item.content);
  return {applied: apply, action, files: writes.map(item => item.file), deny: next,
    note: 'Counts from the next session; a skill typed as /name keeps working, the model cannot start skills or subagents itself.'};
}
