// A clickable copy of an Orkestra document (ADR-0409). The Claude desktop file pane opens only files
// inside the session's folders; `permissions.additionalDirectories` and a junction were refused there,
// a regular file in the working folder opened (29.11.2026). So a configuration or task state document
// the agent reads gets a read-only copy under `<cwd>/.orkestra-belgeler/`; git ignores that folder through
// the repository's `info/exclude`, so the turn-end commit never takes it. A copy, not a hard link: an edit
// through a hard link would change the original past the configuration guard.
import {appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, extname, isAbsolute, join, relative, resolve, sep} from 'node:path';

export const FOLDER = '.orkestra-belgeler';
const AREAS = new Set(['config', 'state']);
const TEXT = new Set(['.md', '.yaml', '.yml']);

// The copy's path relative to `cwd`, or null when the file is no Orkestra document or the copy failed.
export function viewableCopy(root: string, cwd: string, file: string): string | null {
  const source = resolve(cwd, file);
  const inner = relative(root, source);
  if (!inner || inner.startsWith('..') || isAbsolute(inner)) return null;
  if (!AREAS.has(inner.split(sep)[0]) || !TEXT.has(extname(source).toLowerCase())) return null;
  // A working folder inside the data root would copy the root into itself.
  const fromRoot = relative(root, cwd);
  if (!fromRoot.startsWith('..') && !isAbsolute(fromRoot)) return null;
  // A document deleted meanwhile, or a name a text only mentions: nothing to copy.
  if (!existsSync(source)) return null;
  const target = join(cwd, FOLDER, inner);
  try {
    exclude(cwd);
    mkdirSync(dirname(target), {recursive: true});
    if (existsSync(target)) chmodSync(target, 0o644);
    copyFileSync(source, target);
    chmodSync(target, 0o444);
    return relative(cwd, target).split(sep).join('/');
  } catch (error) {
    note(root, 'viewable copy failed: ' + source + ' -> ' + target + ': ' + (error instanceof Error ? error.message : String(error)));
    return null;
  }
}

// Copies of the Orkestra documents a text names by absolute path: a command's output (a JSON one escapes
// backslashes) or a prompt (the successor's `belge:` line). The lazy match stops at the first document
// extension, so a name with spaces (`Plan - 01 (2026-11-29).md`) stays whole.
export function viewableMentions(root: string, cwd: string, text: string | undefined): string[] {
  if (!text) return [];
  const flat = text.replace(/\\\\/g, '\\');
  const head = root.replace(/[\\/]+$/, '').split(/[\\/]/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\\\/]');
  const pattern = new RegExp(head + '[\\\\/][^"\'`<>|*?\\r\\n]*?\\.(?:md|ya?ml)(?![\\w.])', 'gi');
  const copies = new Set<string>();
  for (const match of flat.match(pattern) ?? []) {
    const copy = viewableCopy(root, cwd, match);
    if (copy) copies.add(copy);
  }
  return [...copies];
}

// `info/exclude` of the repository's common folder is shared by every worktree; outside git nothing to do.
function exclude(cwd: string) {
  const common = spawnSync('git', ['rev-parse', '--git-common-dir'], {cwd, encoding: 'utf8', windowsHide: true, timeout: 5000});
  if (common.status !== 0 || !common.stdout.trim()) return;
  const path = join(resolve(cwd, common.stdout.trim()), 'info', 'exclude');
  // Unanchored: the working folder may be below the repository root.
  const line = FOLDER + '/';
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (text.split(/\r?\n/).includes(line)) return;
  mkdirSync(dirname(path), {recursive: true});
  appendFileSync(path, (text && !text.endsWith('\n') ? '\n' : '') + line + '\n');
}

function note(root: string, line: string) {
  try {
    mkdirSync(join(root, 'state'), {recursive: true});
    appendFileSync(join(root, 'state', 'hook-server.log'), new Date().toISOString() + ' ' + line + '\n');
  } catch { /* the hook never fails on its log */ }
}
