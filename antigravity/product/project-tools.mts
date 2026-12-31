// Project tools (ADR-0524): each project has a list of the MCP servers its chats may load, kept in
// `state/project-tools.json` (`projects`), not in the profile: an older installed Orkestra fails closed on a
// profile key it does not know and refused every tool call (14.12.2026); every other known server is denied (`mcp__<id>` in `.claude/settings.local.json`) in each
// folder where the project's chats start and in their existing worktrees, and `.worktreeinclude` copies the
// file into new worktrees. A denied server's tool names leave the prompt (measured 14.12.2026 in
// one project folder: 349 tool names without the deny, 75 with it); its instructions leave only when
// `disabledMcpServers` stops it (below).
// Known servers: the tool names offered in the newest transcripts on this computer, the MCP servers of
// `~/.claude.json`, and the set kept in `state/project-tools.json` (a server denied everywhere no longer shows
// up in transcripts). A claude.ai connector has two names, the desktop app's UUID and the terminal's
// `claude_ai_<Name>`, read from the `mcp_instructions_delta` attachment; both are denied and either one in the
// list allows it. The desktop app's own servers (`ccd_*`) are never denied. A project with no `mcp` list is
// not managed; `tools sync` seeds the list from the servers its last 30 chats called.
import {closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, posix, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {atomicWrite, SETTINGS, INCLUDE} from './lean.mts';
import {census, PROTECTED, projectSlug, projectsDir, RECENT} from './connectors.mts';
import {contains, findProject, parse} from './policy.mts';

type Known = {servers: string[]; aliases: Record<string, string>};
const unique = (items: string[]) => [...new Set(items)].sort();
const stateFile = (root: string) => join(root, 'state', 'project-tools.json');
// ADR-0612: the project lists, connector aliases and tool rules travel to every device in the synced
// `config/project-tools.json`; the servers seen on this computer stay in `state`. A device's older lists in
// `state` move there on its next write.
const SHARED = ['projects', 'aliases', 'tools'];
export const sharedFile = (root: string) => join(root, 'config', 'project-tools.json');
const readJson = (file: string): Record<string, any> => {
  try { const data = JSON.parse(readFileSync(file, 'utf8')); return data && typeof data === 'object' && !Array.isArray(data) ? data : {}; } catch { return {}; }
};
const readState = (root: string): Record<string, any> => {
  const local = readJson(stateFile(root)), shared = readJson(sharedFile(root));
  return {...local, ...shared, projects: shared.projects ?? local.projects, aliases: {...local.aliases, ...shared.aliases}};
};
const writeState = (root: string, patch: Record<string, unknown>) => {
  const next: Record<string, any> = {...readState(root), ...patch};
  for (const [file, keep] of [[sharedFile(root), true], [stateFile(root), false]] as const) {
    const text = JSON.stringify(Object.fromEntries(Object.entries(next).filter(([key, value]) => SHARED.includes(key) === keep && value !== undefined)), null, 2) + '\n';
    if (!existsSync(file) || readFileSync(file, 'utf8') !== text) atomicWrite(file, text);
  }
};
const NAME = /^[A-Za-z0-9:_.-]{1,128}$/;
const server = (tool: string) => /^mcp__(.+?)__/.exec(tool)?.[1] ?? null;
const jsonl = (folder: string) => {
  try { return readdirSync(folder).filter(name => name.endsWith('.jsonl')).map(name => join(folder, name)); } catch { return []; }
};
const newest = (files: string[]) => files.map(file => ({file, at: statSync(file).mtimeMs})).sort((a, b) => b.at - a.at).map(item => item.file);
// The first bytes of a transcript: the tool and connector lists arrive with the first turns.
function head(file: string, bytes: number) {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(Math.min(bytes, statSync(file).size));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) closeSync(fd); }
}

// Servers and connector aliases offered in the given transcripts.
export function offered(files: string[], bytes = 1 << 20): Known {
  const servers: string[] = [], aliases: Record<string, string> = {};
  for (const file of files) for (const line of head(file, bytes).split('\n')) {
    try {
      if (line.includes('"deferred_tools_delta"')) servers.push(...(JSON.parse(line).attachment?.addedNames ?? []).map(server));
      else if (line.includes('"api-request-shape"')) servers.push(...(JSON.parse(line).shape?.tools ?? []).map((tool: any) => server(String(tool?.name))));
      else if (line.includes('"mcp_instructions_delta"')) for (const block of JSON.parse(line).attachment?.addedBlocks ?? []) {
        const named = /^## (\S+)\nThis connector is named "([^"]+)"/.exec(String(block));
        // The terminal heads a block with the server's own name: `## claude.ai Gmail`, `## rea`.
        const title = /^## ([^\n]+)\n/.exec(String(block))?.[1];
        if (named) aliases[named[1]] = 'claude_ai_' + named[2].replace(/ /g, '_');
        else if (title?.startsWith('claude.ai ')) servers.push('claude_ai_' + title.slice(10).replace(/ /g, '_'));
        else if (title && NAME.test(title) && !title.includes(':')) servers.push(title);
      }
    } catch {}
  }
  return {servers: unique(servers.filter((id): id is string => !!id)), aliases};
}

// Known servers: the kept set, the newest chats on this computer and `~/.claude.json`; kept back when `apply`.
export function knownServers(root: string, options: {projects?: string; claudeJson?: string; apply?: boolean; folders?: number} = {}) {
  const projects = options.projects ?? projectsDir();
  const data = readState(root), kept: Known = {servers: data.servers ?? [], aliases: data.aliases ?? {}};
  let folders: string[] = [];
  try { folders = readdirSync(projects).map(name => join(projects, name)); } catch {}
  const recent = newest(folders).slice(0, options.folders ?? 10).map(folder => newest(jsonl(folder))[0]).filter(Boolean);
  const seen = offered(recent);
  let user: string[] = [];
  try {
    const data = JSON.parse(readFileSync(options.claudeJson ?? join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8'));
    user = [...Object.keys(data.mcpServers ?? {}), ...Object.values(data.projects ?? {}).flatMap((item: any) => Object.keys(item?.mcpServers ?? {}))];
  } catch {}
  const known: Known = {servers: unique([...kept.servers, ...seen.servers, ...user]), aliases: {...kept.aliases, ...seen.aliases}};
  if (options.apply && (JSON.stringify(known) !== JSON.stringify(kept) || !existsSync(sharedFile(root)))) writeState(root, known);
  return known;
}

// Every name of a server: its own and its connector alias, either direction.
const names = (id: string, aliases: Record<string, string>) =>
  unique([id, ...(aliases[id] ? [aliases[id]] : []), ...Object.keys(aliases).filter(key => aliases[key] === id)]);
// The desktop app's own servers: `ccd_*` and the four its system prompt sends the model to (Terminal panel,
// scheduled tasks, cloud sessions, connector suggestions); together ~14 tool names, never denied.
export const APP = /^(?:ccd_.*|terminal|scheduled-tasks|claude-code-remote|mcp-registry)$/;
export const allowedBy = (list: string[], id: string, aliases: Record<string, string>) =>
  APP.test(id) || PROTECTED.test(id) || names(id, aliases).some(name => list.includes(name));

// A user-wide plugin that brings an MCP server the list leaves out is switched off in the project
// (`enabledPlugins` false): an MCP deny alone keeps its skills in every chat's skill listing (measured
// 14.12.2026: ElevenLabs' 45 skills, 11,452 of 29,982 listing characters). A plugin with no server stays.
export function pluginPlan(current: Record<string, unknown>, enabled: string[], known: Known, list: string[]) {
  const next = {...current};
  for (const plugin of enabled) {
    const servers = known.servers.filter(id => id.startsWith('plugin_' + plugin.split('@')[0] + '_'));
    if (!servers.length) continue;
    if (servers.some(id => allowedBy(list, id, known.aliases))) { if (next[plugin] === false) delete next[plugin]; }
    else next[plugin] = false;
  }
  return next;
}
// A deny takes a server's tools out but Claude Code still starts it and sends its instructions (measured
// 14.12.2026 in one project folder: rea and Claude Docs, 9,100 characters). `disabledMcpServers` of the
// folder's entry in `~/.claude.json` stops it; Claude Code keys the entry by the main checkout's git root,
// which the repository's worktrees share (measured: a worktree with no entry took the checkout's).
// shortcut: a connector alias reads `_` back as a space; a connector whose name has `_` stays on, keep its title then.
const label = (id: string) => id.startsWith('claude_ai_') ? 'claude.ai ' + id.slice(10).replace(/_/g, ' ') : id;
export function disablePlan(current: string[], known: Known, list: string[]) {
  const all = unique([...known.servers, ...Object.values(known.aliases)]).filter(id => !id.startsWith('plugin_'));
  const managed = new Set(all.map(label));
  return unique([...current.filter(name => !managed.has(name)), ...all.filter(id => !allowedBy(list, id, known.aliases)).map(label)]);
}
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const claudeJson = () => join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
// ADR-0537: the desktop app does not let a folder under `.claude/worktrees` inherit a trusted parent's
// trust, so each session started in a new worktree asked "Trust this workspace?" (live 15.12.2026, `pe-1637`
// under a trusted parent). Before `start_session` runs, a folder under a trusted one gets its own key,
// in the app's form (forward slashes). The home folder and a drive root pass nothing on, as in the app.
// shortcut: `use_worktree: true` makes a folder whose name the app picks, so only a named `cwd` is covered.
export function inheritTrust(folder: string, file = claudeJson()) {
  if (!isAbsolute(folder) || !existsSync(file)) return false;
  const fold = (path: string) => { const p = path.replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? p.toLowerCase() : p; };
  const config = JSON.parse(readFileSync(file, 'utf8')), projects = config.projects ?? {};
  const trusted = new Set(Object.entries(projects).filter(([, entry]) => (entry as any)?.hasTrustDialogAccepted === true).map(([key]) => fold(key)));
  const key = resolve(folder).replace(/\\/g, '/'), home = fold(homedir());
  if (trusted.has(fold(key))) return false;
  for (let dir = posix.dirname(key); dir !== posix.dirname(dir); dir = posix.dirname(dir)) {
    if (fold(dir) === home || !dir.includes('/') || !trusted.has(fold(dir))) continue;
    config.projects = {...projects, [key]: {...projects[key], hasTrustDialogAccepted: true}};
    atomicWrite(file, JSON.stringify(config, null, 2));
    return true;
  }
  return false;
}
export function configKey(folder: string) {
  const git = (arg: string) => {
    const run = spawnSync('git', ['-C', folder, 'rev-parse', '--path-format=absolute', arg], {encoding: 'utf8', windowsHide: true, timeout: 5000});
    return run.status === 0 ? run.stdout.trim() : '';
  };
  const common = git('--git-common-dir');
  return (common && basename(common) === '.git' ? dirname(common) : git('--show-toplevel') || folder).replace(/\\/g, '/');
}
// User skills (`<claudeDir>/skills/*/SKILL.md`) whose description names a left-out server are "off"
// (REA's `reverse-engineer-anything`, 537 listing characters); one naming only allowed servers comes back.
export function skillPlan(current: Record<string, unknown>, known: Known, list: string[]) {
  const next = {...current};
  let names: string[] = [];
  try { names = readdirSync(join(claudeDir(), 'skills')); } catch {}
  const servers = unique([...known.servers, ...Object.values(known.aliases)]).filter(id => !id.startsWith('plugin_') && !APP.test(id) && !PROTECTED.test(id));
  for (const name of names) {
    let text = '';
    try { text = /^description:(.*)$/m.exec(readFileSync(join(claudeDir(), 'skills', name, 'SKILL.md'), 'utf8'))?.[1] ?? ''; } catch {}
    const hits = servers.filter(id => new RegExp('\\b' + label(id).replace(/^claude\.ai /, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(text));
    if (!hits.length) continue;
    if (hits.some(id => !allowedBy(list, id, known.aliases))) next[name] = 'off';
    else if (next[name] === 'off') delete next[name];
  }
  return next;
}
const userPlugins = () => {
  try {
    const data = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8'));
    return Object.entries(data.enabledPlugins ?? {}).filter(([, on]) => on === true).map(([id]) => id);
  } catch { return []; }
};

// The folders where the project's chats start (their transcripts' `cwd`, a worktree's taken back to its
// checkout), the workspace itself, and each one's existing Claude Code worktrees.
export function sessionFolders(workspace: string, projects = projectsDir()) {
  const slug = projectSlug(workspace), bases = new Set([workspace]);
  let folders: string[] = [];
  try { folders = readdirSync(projects).filter(name => name === slug || name.startsWith(slug + '-')); } catch {}
  for (const folder of folders) {
    const file = newest(jsonl(join(projects, folder)))[0];
    const cwd = file && /"cwd":("(?:[^"\\]|\\.)*")/.exec(head(file, 64 * 1024))?.[1];
    if (!cwd) continue;
    const base = (JSON.parse(cwd) as string).replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]?$/, '');
    if (contains(workspace, base) && existsSync(base)) bases.add(base);
  }
  const result = new Set<string>();
  for (const base of bases) {
    result.add(base);
    try { for (const entry of readdirSync(join(base, '.claude', 'worktrees'), {withFileTypes: true})) if (entry.isDirectory()) result.add(join(base, '.claude', 'worktrees', entry.name)); } catch {}
  }
  return [...result].sort();
}

// The deny list for one folder: a rule for a known server follows the project list (the list wins over an
// earlier hand-written rule), every other rule stays; the order of the kept rules does not change.
// With the project's tool rules (`tools`, null: not managed) a tool rule of a known server follows them too.
export function denyPlan(deny: string[], known: Known, list: string[], tools: string[] | null = null) {
  const all = unique([...known.servers, ...Object.values(known.aliases), ...Object.keys(known.aliases)]);
  const want = new Set([...all.filter(id => !allowedBy(list, id, known.aliases)).map(id => 'mcp__' + id), ...(tools ?? [])]);
  const managed = new Set(all.map(id => 'mcp__' + id));
  const toolRule = (rule: string) => !!tools && all.some(id => rule.startsWith('mcp__' + id + '__'));
  return [...deny.filter(rule => !(managed.has(rule) || toolRule(rule)) || want.has(rule)), ...[...want].filter(rule => !deny.includes(rule)).sort()];
}
// A tool rule `SERVER__PATTERN` under each name of its server: a connector's desktop UUID and its terminal
// `claude_ai_<Name>` (30.12.2026: ElevenLabs rules written only under the UUID let 292 tools into a chat).
export function toolRules(root: string, project: string, known: Known) {
  const rules = readState(root).tools?.[project];
  if (!Array.isArray(rules)) return null;
  return unique(rules.filter((rule: unknown): rule is string => typeof rule === 'string' && rule.includes('__')).flatMap(rule => {
    const [id, ...rest] = rule.split('__');
    return names(id, known.aliases).map(name => 'mcp__' + name + '__' + rest.join('__'));
  }));
}

// The servers the project's last chats called, by their readable name (a connector by its alias).
export function seedList(workspace: string, known: Known, projects = projectsDir()) {
  const slug = projectSlug(workspace);
  let folders: string[] = [];
  try { folders = readdirSync(projects).filter(name => name === slug || name.startsWith(slug + '-')); } catch {}
  const files = newest(folders.flatMap(folder => jsonl(join(projects, folder)))).slice(0, RECENT);
  return unique(Object.keys(census(files).used).filter(id => !PROTECTED.test(id) && !APP.test(id)).map(id => known.aliases[id] ?? id));
}

export const projectList = (root: string, project: string): string[] | null => {
  const list = readState(root).projects?.[project];
  return Array.isArray(list) ? list.filter((item: unknown): item is string => typeof item === 'string' && NAME.test(item)) : null;
};
// ADR-0616: the desktop app ignores `disabledMcpServers` for claude.ai connectors (31.12.2026: Google Docs, Drive and
// Slides `connected` in a folder whose entry lists them; Canva and Figma, off in the account, `disabled`); a deny takes
// only their tools out. The connectors whose instructions reached the project's newest chat while its list leaves them out.
export function instructionLeaks(root: string, project: string, workspace: string, projects = projectsDir()) {
  const list = projectList(root, project);
  if (!list) return [];
  const slug = projectSlug(workspace);
  let folders: string[] = [];
  try { folders = readdirSync(projects).filter(name => name === slug || name.startsWith(slug + '-')); } catch {}
  const file = newest(folders.flatMap(folder => jsonl(join(projects, folder))))[0];
  if (!file) return [];
  const seen = offered([file]), aliases = {...readState(root).aliases, ...seen.aliases};
  const connectors = [...Object.keys(seen.aliases), ...seen.servers.filter(id => id.startsWith('claude_ai_'))];
  return unique(connectors.filter(id => !allowedBy(list, id, aliases)).map(id => aliases[id] ?? id));
}
const setList = (root: string, project: string, list: string[]) => writeState(root, {projects: {...readState(root).projects, [project]: unique(list)}});
// One project's folders follow its list; files are written only when they change and `apply` is set.
export function syncProject(root: string, project: string, workspace: string, options: {apply?: boolean; projects?: string; known?: Known} = {}) {
  const list = projectList(root, project);
  if (!list) return {project, managed: false};
  const known = options.known ?? knownServers(root, {projects: options.projects, apply: options.apply});
  const enabled = userPlugins(), tools = toolRules(root, project, known);
  const folders = sessionFolders(workspace, options.projects).map(folder => {
    const file = join(folder, SETTINGS), include = join(folder, INCLUDE);
    const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings file is not a JSON object: ' + file);
    const deny: string[] = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
    const next = denyPlan(deny, known, list, tools);
    const current = settings.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : {};
    const plugins = pluginPlan(current, enabled, known, list);
    const overrides = settings.skillOverrides && typeof settings.skillOverrides === 'object' ? settings.skillOverrides : {};
    const skills = skillPlan(overrides, known, list);
    const changed = JSON.stringify(next) !== JSON.stringify(deny) || JSON.stringify(plugins) !== JSON.stringify(current)
      || JSON.stringify(skills) !== JSON.stringify(overrides);
    if (options.apply && changed) {
      const {enabledPlugins: _, skillOverrides: __, ...rest} = settings;
      atomicWrite(file, JSON.stringify({...rest, permissions: {...settings.permissions, deny: next},
        ...(Object.keys(plugins).length ? {enabledPlugins: plugins} : {}),
        ...(Object.keys(skills).length ? {skillOverrides: skills} : {})}, null, 2) + '\n');
      const lines = existsSync(include) ? readFileSync(include, 'utf8').split(/\r?\n/) : [];
      if (!lines.includes(SETTINGS)) atomicWrite(include, [...lines.filter(Boolean), SETTINGS].join('\n') + '\n');
    }
    return {folder, changed, plugins_off: Object.keys(plugins).filter(id => plugins[id] === false), denied: next.filter(rule => rule.startsWith('mcp__') && !rule.slice(5).includes('__')).length};
  });
  // A git root outside the workspace (C:\Mert holds several projects and other chats) is left alone.
  const keys = unique(sessionFolders(workspace, options.projects).map(configKey)).filter(key => contains(workspace, key));
  const config = existsSync(claudeJson()) ? JSON.parse(readFileSync(claudeJson(), 'utf8')) : {};
  let stopped = false;
  for (const key of keys) {
    const entry = config.projects?.[key] ?? {}, current: string[] = Array.isArray(entry.disabledMcpServers) ? entry.disabledMcpServers : [];
    const want = disablePlan(current, known, list);
    if (JSON.stringify(want) === JSON.stringify(current) || (!want.length && !config.projects?.[key])) continue;
    config.projects = {...config.projects, [key]: {...entry, disabledMcpServers: want}};
    stopped = true;
  }
  if (options.apply && stopped) atomicWrite(claudeJson(), JSON.stringify(config, null, 2));
  return {project, managed: true, allowed: list, folders, stopped: keys, servers_changed: stopped};
}

// PreToolUse: the server of an `mcp__` call that the project's list leaves out, or null.
export function mcpRefusal(root: string, tool: string, project: string) {
  const id = server(tool);
  if (!id) return null;
  const data = readState(root), list = data.projects?.[project];
  if (!Array.isArray(list)) return null;
  const aliases: Record<string, string> = data.aliases ?? {};
  return allowedBy(list, id, aliases) ? null : aliases[id] ?? id;
}

export const deviceProjects = (root: string): [string, string][] => {
  const file = join(root, 'config', 'device.yaml');
  const projects = existsSync(file) ? (parse(file) as any)?.projects ?? {} : {};
  return Object.entries(projects as Record<string, any>).filter(([, value]) => typeof value?.workspace === 'string').map(([name, value]) => [name, value.workspace]);
};
// `tools project [PROJECT] | tools allow|disallow SERVER [--project P] | tools deny-tool|allow-tool SERVER__PATTERN [--project P] | tools sync [--project P]`.
export function projectToolsCommand(root: string, cwd: string, action: string, options: {server?: string; project?: string; projects?: string} = {}) {
  const here = findProject(root, cwd);
  const pick = options.project ?? (action === 'project' ? options.server : undefined) ?? here?.project;
  const targets = action === 'sync' && !options.project ? deviceProjects(root)
    : deviceProjects(root).filter(([name]) => name === pick);
  if (!targets.length) throw new Error('no Orkestra project here; name one with --project (device.yaml lists them)');
  const known = knownServers(root, {projects: options.projects, apply: action !== 'project'});
  const seed = (project: string, workspace: string) => {
    if (projectList(root, project)) return false;
    setList(root, project, seedList(workspace, known, options.projects));
    return true;
  };
  if (action === 'project') {
    const [project, workspace] = targets[0];
    const list = projectList(root, project);
    return {project, managed: !!list, allowed: list ?? seedList(workspace, known, options.projects),
      denied: list ? known.servers.filter(id => !allowedBy(list, id, known.aliases)).map(id => known.aliases[id] ?? id) : [],
      folders: sessionFolders(workspace, options.projects),
      note: list ? 'Değişiklik yeni sohbette geçerli.' : 'Liste yok: `orkestra tools sync --project ' + project + '` bu önerilen listeyle başlatır.'};
  }
  if (action === 'allow' || action === 'disallow') {
    const name = options.server;
    if (!name || !NAME.test(name)) throw new Error('tools ' + action + ' SERVER [--project P]');
    if (PROTECTED.test(name) || APP.test(name)) throw new Error('the desktop app\'s own server ' + name + ' is always allowed');
    const [project, workspace] = targets[0];
    seed(project, workspace);
    const list = projectList(root, project)!;
    const next = action === 'allow' ? unique([...list, name]) : list.filter(item => !names(name, known.aliases).includes(item));
    setList(root, project, next);
    return {...syncProject(root, project, workspace, {apply: true, projects: options.projects, known}), note: 'Yeni sohbette geçerli; açık sohbetler değişmez.'};
  }
  if (action === 'deny-tool' || action === 'allow-tool') {
    const match = /^([A-Za-z0-9:_.-]{1,128}?)__([A-Za-z0-9_*.-]{1,128})$/.exec(options.server ?? '');
    if (!match) throw new Error('tools ' + action + ' SERVER__PATTERN [--project P] (example: claude_ai_Elevenlabs_MCP__agents_*)');
    const [project, workspace] = targets[0], [, id, pattern] = match;
    // Kept under the device-neutral name: a connector's `claude_ai_<Name>`, not this computer's UUID.
    const rule = (known.aliases[id] ?? id) + '__' + pattern, all = readState(root).tools ?? {};
    const current: string[] = Array.isArray(all[project]) ? all[project] : [];
    const kept = current.filter(item => !names(id, known.aliases).some(name => item === name + '__' + pattern));
    writeState(root, {tools: {...all, [project]: unique(action === 'deny-tool' ? [...kept, rule] : kept)}});
    return {...syncProject(root, project, workspace, {apply: true, projects: options.projects, known}), note: 'Yeni sohbette geçerli; açık sohbetler değişmez.'};
  }
  if (action !== 'sync') throw new Error('tools project [PROJECT] | tools allow|disallow SERVER [--project P] | tools deny-tool|allow-tool SERVER__PATTERN [--project P] | tools sync [--project P]');
  return targets.map(([project, workspace]) => ({seeded: seed(project, workspace),
    ...syncProject(root, project, workspace, {apply: true, projects: options.projects, known})}));
}
