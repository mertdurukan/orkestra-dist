// Connector profile (ADR-0473 C3): MCP servers this workspace's work never calls are denied in its
// `.claude/settings.local.json` (`permissions.deny: ["mcp__<server>"]`), which removes their tool definitions
// from every request of the next session; `.worktreeinclude` copies the file into new worktrees (as lean.mts).
// Available servers come from the workspace's own transcripts: the tool list of each request
// (`api-request-shape`) and the names of deferred tools (`deferred_tools_delta`); used servers from the
// `tool_use` blocks of the same transcripts. The desktop app's own `ccd_*` servers are never denied: the app
// and its mods call them. `set_session_connector_enabled` is not used: it switches a connector for the
// whole account, not for one workspace. Dry run unless --apply.
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {atomicWrite, SETTINGS, INCLUDE} from './lean.mts';

export const PROTECTED = /^ccd_/;
export const RECENT = 30;
const server = (tool: string) => /^mcp__(.+?)__/.exec(tool)?.[1] ?? null;
// Claude Code names a project's transcript folder after its path, every non-alphanumeric character a dash;
// the workspace's worktrees (`.claude/worktrees/<name>`) get their own folders under the same prefix.
export const projectSlug = (path: string) => resolve(path).replace(/[^A-Za-z0-9]/g, '-');
export const projectsDir = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');

type Load = {tools: number; chars: number; deferred: number};
export type Census = {sessions: number; available: Record<string, Load>; used: Record<string, number>};
// The newest `recent` transcripts of the workspace and its worktrees.
export function transcripts(workspace: string, projects = projectsDir(), recent = RECENT) {
  const slug = projectSlug(workspace);
  let folders: string[] = [];
  try { folders = readdirSync(projects).filter(name => name === slug || name.startsWith(slug + '--claude-worktrees-')); } catch { return []; }
  return folders.flatMap(folder => {
    try { return readdirSync(join(projects, folder)).filter(name => name.endsWith('.jsonl')).map(name => join(projects, folder, name)); }
    catch { return []; }
  }).map(file => ({file, at: statSync(file).mtimeMs})).sort((a, b) => b.at - a.at).slice(0, recent).map(item => item.file);
}
// Servers offered and called in the given transcripts, newest first. A server's load is its schema
// characters in the newest transcript that carried it in full (`tools`); deferred tools enter by name only.
export function census(files: string[]): Census {
  const available: Record<string, Load> = {}, used: Record<string, number> = {};
  for (const file of files) {
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    let shape: unknown[] = [];
    const deferred = new Set<string>();
    for (const line of text.split('\n')) {
      if (line.includes('"api-request-shape"')) {
        try { const tools = JSON.parse(line).shape?.tools; if (Array.isArray(tools)) shape = tools; } catch {}
      } else if (line.includes('"deferred_tools_delta"')) {
        try { for (const name of JSON.parse(line).attachment?.addedNames ?? []) deferred.add(name); } catch {}
      } else if (line.includes('"tool_use"')) {
        try {
          for (const block of JSON.parse(line).message?.content ?? []) {
            const id = block?.type === 'tool_use' && typeof block.name === 'string' ? server(block.name) : null;
            if (id) used[id] = (used[id] ?? 0) + 1;
          }
        } catch {}
      }
    }
    const here: Record<string, Load> = {};
    for (const tool of shape as {name?: unknown}[]) {
      const id = typeof tool?.name === 'string' ? server(tool.name) : null;
      if (id) { const load = here[id] ??= {tools: 0, chars: 0, deferred: 0}; load.tools++; load.chars += JSON.stringify(tool).length; }
    }
    for (const name of deferred) {
      const id = server(name);
      if (id && !shape.some((tool: any) => tool?.name === name)) (here[id] ??= {tools: 0, chars: 0, deferred: 0}).deferred++;
    }
    for (const [id, load] of Object.entries(here)) if (!available[id] || (!available[id].chars && load.chars)) available[id] = load;
  }
  return {sessions: files.length, available, used};
}

const serverDenies = (deny: string[]) => deny.filter(rule => rule.startsWith('mcp__') && rule.length > 5 && !rule.slice(5).includes('__'));
// `orkestra connectors status | suggest | off [SERVER] | on [SERVER] [--apply]`.
export function connectorsCommand(workspace: string, options: {action: string; server?: string; apply?: boolean; projects?: string; recent?: number}) {
  const {action, apply = false} = options;
  const file = join(workspace, SETTINGS), include = join(workspace, INCLUDE);
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings file is not a JSON object: ' + file);
  const deny: string[] = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
  const denied = serverDenies(deny).map(rule => rule.slice(5));
  if (!['status', 'suggest', 'off', 'on'].includes(action)) throw new Error('connectors status | suggest | off|on [SERVER] [--apply]');
  const found = census(transcripts(workspace, options.projects, options.recent));
  const unused = Object.keys(found.available).filter(id => !found.used[id] && !PROTECTED.test(id) && !denied.includes(id)).sort();
  const load = (ids: string[]) => ids.reduce((sum, id) => sum + (found.available[id]?.chars ?? 0), 0);
  if (action === 'status' || action === 'suggest')
    return {file, sessions: found.sessions, denied, used: found.used, suggest: unused,
      suggest_chars: load(unused), available: found.available};
  if (options.server && PROTECTED.test(options.server)) throw new Error('the desktop app\'s own server ' + options.server + ' is never denied');
  const chosen = options.server ? [options.server] : action === 'off' ? unused : denied;
  const next = action === 'off' ? [...deny, ...chosen.map(id => 'mcp__' + id).filter(rule => !deny.includes(rule))]
    : deny.filter(rule => !chosen.map(id => 'mcp__' + id).includes(rule));
  const lines = existsSync(include) ? readFileSync(include, 'utf8').split(/\r?\n/) : [];
  const writes: {file: string; content: string}[] = [
    {file, content: JSON.stringify({...settings, permissions: {...settings.permissions, deny: next}}, null, 2) + '\n'}];
  if (action === 'off' && chosen.length && !lines.includes(SETTINGS))
    writes.push({file: include, content: [...lines.filter(Boolean), SETTINGS].join('\n') + '\n'});
  if (apply) for (const item of writes) atomicWrite(item.file, item.content);
  return {applied: apply, action, servers: chosen, chars: load(chosen), files: writes.map(item => item.file), deny: next,
    note: 'Counts from the next session; `connectors on SERVER --apply` gives a server back.'};
}
