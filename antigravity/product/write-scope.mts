// Where a tool call writes, and whether the target is inside the task's write area.
import {dirname, isAbsolute, relative, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {checkout} from './memory.mts';
import {type Bag, type HookEvent, MCP_WRITE, pick, reader} from './hook-event.mts';
import {type Candidate, patchTargets, shellTargets, within} from './shell-lines.mts';
import {externalAction} from './git-rules.mts';
import {workTree} from './write-locks.mts';

// A temp or scratch target: inside a git work tree only its path within the tree counts, so a
// repository that happens to live under the temp folder is no scratch (ADR-0423).
export function scratch(target: string) {
  const tree = workTree(target);
  return tree ? SCRATCH.test(relative(tree, target)) : SCRATCH.test(target) || within(tmpdir(), target);
}
// Shell-authored code (ADR-0384): heredocs, `echo >`, `sed -i` and inline interpreter code pass the
// text through shell quoting, which eats backslashes and escapes (a Windows path in a mode file broke
// twice, 27.11.2026). Source files are written with Write/Edit; temporary and scratch folders are free.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|pyw|rb|go|rs|java|kts?|cs|c|h|cc|cpp|hpp|php|swift|scala|lua|sh|bash|ps1|psm1|sql|vue|svelte)$/i;
const SCRATCH = /(?:^|[\\/])(?:tmp|temp|scratch(?:pad)?)(?:[\\/]|$)/i;
export function shellCode(command: string, cwd: string): string | null {
  const authored: string[] = [];
  shellTargets(command, cwd, cwd, 0, authored);
  const code = authored.find(target => CODE_FILE.test(target) && !scratch(target));
  return code === undefined ? null : code.replaceAll('\\', '/');
}
export function inScope(event: HookEvent, scope: string[], workspace: string) {
  if (!scope.length || !event.path) return true;
  return placed(resolve(event.cwd, event.path), scope, workspace);
}
// Workspace-relative form of an absolute target (forward slashes); outside the workspace: the absolute path.
function shown(target: string, workspace: string) {
  const difference = relative(resolve(workspace), target).replaceAll('\\','/');
  return difference.startsWith('..') || isAbsolute(difference) ? target.replaceAll('\\','/') : difference || '.';
}
// Windows file names ignore letter case, so placement does too there (`SRC\a.ts` is inside `src`).
const fold = (text: string) => process.platform === 'win32' ? text.toLowerCase() : text;
// The folder scope entries are relative to: the workspace, or a git worktree of the workspace's own
// repository that holds the target (Claude desktop runs sessions in `<workspace>/.claude/worktrees/<name>`,
// where `src/ok.txt` became `.claude/worktrees/<name>/src/ok.txt` and was refused, 27.11.2026).
// A checkout of another repository is not the workspace.
function scopeBase(target: string, workspace: string) {
  const own = checkout(resolve(workspace)), held = checkout(dirname(target));
  if (!own || !held || fold(held.root) === fold(resolve(workspace))) return workspace;
  return fold(held.common) === fold(own.common) ? held.root : workspace;
}
function placed(target: string, scope: string[], workspace: string) {
  const difference = fold(relative(resolve(scopeBase(target, workspace)), target).replaceAll('\\','/'));
  if (difference.startsWith('..') || isAbsolute(difference)) return false;
  return scope.map(fold).some(entry => difference === entry || difference.startsWith(entry + '/'));
}

// Path arguments by key name, at the top level and one level into lists and objects (`edits[].path`).
const PATH_KEY = /^(?:paths?|files?|file_?name|file_?path|relative_?path|path_?in_?project|absolute_?path|notebook_?path|target_?(?:file|path)|(?:new|old)_?path|(?:source|destination|dest)(?:_?path)?)$/i;
function pathArgs(args: Bag | undefined, depth = 0) {
  const found: string[] = [];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (PATH_KEY.test(key)) {
      if (typeof value === 'string' && value) found.push(value);
      else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string' && item) found.push(item);
    }
    if (depth === 0 && value && typeof value === 'object')
      for (const item of Array.isArray(value) ? value : [value]) if (item && typeof item === 'object') found.push(...pathArgs(item, 1));
  }
  return found.map(item => item.replace(/^file:\/\/(?=\/?[A-Za-z]:|\/)/i, '').replace(/^\/(?=[A-Za-z]:)/, ''));
}
export function toolTargets(event: HookEvent): Candidate | null {
  const at = (list: string[]) => ({targets: list.map(item => resolve(event.cwd, item)), unresolved: !list.length});
  if (event.tool === 'shell') return event.command ? shellTargets(event.command, event.cwd) : null;
  if (event.tool === 'write' || event.tool === 'delete') return at(event.path ? [event.path] : []);
  const leaf = event.name.split(/__|:/).at(-1) ?? event.name;
  if (/^apply_?patch$/i.test(leaf)) return at(patchTargets(pick(event.args, ['input','patch','patch_text','content','diff']) ?? ''));
  const paths = pathArgs(event.args);
  if (event.tool === 'mcp') {
    if (externalAction(event) || !MCP_WRITE.test(leaf) || !paths.length) return null;
    return at(paths);
  }
  if (reader(leaf) || !paths.length) return null;
  return at(paths);
}
export type Violation = {gate: 'scope_shell'|'scope_tool'; reason: 'out_of_scope'|'unresolved'|'empty_scope'; targets: string[]};
export function scopeViolation(event: HookEvent, task: Bag | null, workspace: string): Violation | null {
  if (!task || event.phase !== 'pre') return null;
  const candidate = toolTargets(event);
  if (!candidate) return null;
  const gate = event.tool === 'shell' ? 'scope_shell' : 'scope_tool';
  const scope: string[] = task.scope ?? [];
  const show = (list: string[]) => list.map(item => shown(item, workspace));
  if (!scope.length) {
    if (!task.scope_strict || task.phase !== 'execution') return null;
    return {gate, reason:'empty_scope', targets: show(candidate.targets)};
  }
  // File tools with a scope are already denied outright by `gate` (enforced since ADR-0353).
  if (event.tool === 'write' || event.tool === 'delete') return null;
  const outside = candidate.targets.filter(item => !placed(item, scope, workspace));
  if (candidate.unresolved) return {gate, reason:'unresolved', targets: show(outside)};
  return outside.length ? {gate, reason:'out_of_scope', targets: show(outside)} : null;
}
