// On-demand MCP servers for Jira, GitHub and PostgreSQL (ADR-0372). The package bundles no MCP server
// (ADR-0370: every bundled tool definition sits in every model call). `mcp enable SERVICE` writes one
// server into the workspace's own MCP file for one platform, `mcp disable` removes it, `mcp status`
// lists what is there. Dry run unless --apply. Secrets are never written: configs reference
// environment variables. The hooks gate the resulting tool calls like any other external operation.
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {renameWithRetry} from './fsutil.mts';

function atomicWrite(file: string, content: string) {
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, content, 'utf8');
  renameWithRetry(temp, file);
}

export const MCP_SERVICES = ['jira', 'github', 'postgresql'] as const;
export const MCP_PLATFORMS = ['claude-code', 'cursor', 'antigravity'] as const;
type Service = typeof MCP_SERVICES[number];
type Platform = typeof MCP_PLATFORMS[number];
type Bag = Record<string, unknown>;

// Server key per service; the hook classifies tool names by it (atlassian/jira, github, sql).
const KEY: Record<Service, string> = {jira: 'atlassian', github: 'github', postgresql: 'dbhub'};
const FILE: Record<Exclude<Platform, 'antigravity'>, string> = {
  'claude-code': '.mcp.json', cursor: join('.cursor', 'mcp.json')};
const DBHUB_TOML = join('.orkestra', 'dbhub.toml');
const ATLASSIAN = 'https://mcp.atlassian.com/v2/mcp';
// GitHub remote server, three toolsets, read-only: about 4k tokens of definitions instead of 40k+.
const GITHUB = 'https://api.githubcopilot.com/mcp/';
const GITHUB_HEADERS = {'X-MCP-Toolsets': 'repos,issues,pull_requests', 'X-MCP-Readonly': 'true'};

const variable = (platform: Platform, name: string) => platform === 'cursor' ? '${env:' + name + '}' : '${' + name + '}';

export function serverEntry(service: Service, platform: Platform, workspace: string): Bag {
  if (service === 'jira') {
    if (platform === 'claude-code') return {type: 'http', url: ATLASSIAN};
    return platform === 'cursor' ? {url: ATLASSIAN} : {serverUrl: ATLASSIAN};
  }
  if (service === 'github') {
    // Antigravity sends MCP header values verbatim (agy 1.5.18, live run 27.11.2026: `${VAR}`,
    // `${env:VAR}`, `$VAR`, `%VAR%` all arrived unexpanded), so a token reference cannot stand in
    // for the secret, and a secret is never written to the file. Antigravity has a shell: `gh`.
    if (platform === 'antigravity')
      throw new Error('GitHub MCP is not available for antigravity: its MCP headers do not expand environment variables and a token is never written to the file; use the gh CLI from the shell');
    const headers = {Authorization: 'Bearer ' + variable(platform, 'GITHUB_PAT'), ...GITHUB_HEADERS};
    if (platform === 'claude-code') return {type: 'http', url: GITHUB, headers};
    return platform === 'cursor' ? {url: GITHUB, headers} : {serverUrl: GITHUB, headers};
  }
  // dbhub: 2 tools (~260 tokens); read-only, row and time limits come from its TOML (no CLI flags).
  const args = ['-y', '@bytebase/dbhub@latest', '--transport', 'stdio', '--config', join(workspace, DBHUB_TOML)];
  // Claude Code on native Windows starts npx through cmd /c.
  if (platform === 'claude-code' && process.platform === 'win32') return {type: 'stdio', command: 'cmd', args: ['/c', 'npx', ...args]};
  return platform === 'claude-code' ? {type: 'stdio', command: 'npx', args} : {command: 'npx', args};
}

// The DSN stays in the environment (PG_DSN); a read-only database role is still required.
export const DBHUB_CONFIG = [
  '# Orkestra: dbhub read-only source. Use a read-only database role; readonly is a guardrail.',
  '[[sources]]', 'id = "main"', 'dsn = "${PG_DSN}"', 'query_timeout = 30', '',
  '[[tools]]', 'name = "execute_sql"', 'source = "main"', 'readonly = true', 'max_rows = 200', '',
  '[[tools]]', 'name = "search_objects"', 'source = "main"', ''].join('\n');

function read(path: string): Bag {
  if (!existsSync(path)) return {mcpServers: {}};
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MCP file is not a JSON object: ' + path);
  return {...value, mcpServers: {...(value.mcpServers ?? {})}};
}

export function mcpCommand(workspace: string, options: {action: string; service?: string; platform?: string; apply?: boolean; home?: string}) {
  const {action, service, apply = false} = options;
  const platform = (options.platform ?? 'claude-code') as Platform;
  if (!MCP_PLATFORMS.includes(platform)) throw new Error('mcp platform must be one of ' + MCP_PLATFORMS.join(', '));
  // Antigravity reads global ~/.gemini/config/mcp_config.json (or plugin-bundled mcp_config.json), not workspace .agents/.
  const path = platform === 'antigravity'
    ? join(options.home ?? homedir(), '.gemini', 'config', 'mcp_config.json')
    : join(workspace, FILE[platform]);
  const config = read(path);
  const servers = config.mcpServers as Bag;
  if (action === 'status')
    return {platform, file: path, services: Object.fromEntries(MCP_SERVICES.map(item => [item, Object.hasOwn(servers, KEY[item])]))};
  if (!['enable', 'disable'].includes(action) || !MCP_SERVICES.includes(service as Service))
    throw new Error('mcp status | mcp enable|disable ' + MCP_SERVICES.join('|') + ' [--platform P] [--apply]');
  const key = KEY[service as Service];
  const writes: {file: string; content: string}[] = [];
  if (action === 'enable') {
    servers[key] = serverEntry(service as Service, platform, workspace);
    if (service === 'postgresql' && !existsSync(join(workspace, DBHUB_TOML)))
      writes.push({file: join(workspace, DBHUB_TOML), content: DBHUB_CONFIG});
  } else delete servers[key];
  writes.unshift({file: path, content: JSON.stringify(config, null, 2) + '\n'});
  if (apply) for (const item of writes) {mkdirSync(dirname(item.file), {recursive: true}); atomicWrite(item.file, item.content);}
  const needs = service === 'github' ? ['GITHUB_PAT (fine-grained, read-only)'] : service === 'postgresql' ? ['PG_DSN (read-only role)'] : ['Atlassian OAuth on first use'];
  return {applied: apply, platform, service, server: key, action, files: writes.map(item => item.file),
    entry: servers[key] ?? null, needs: action === 'enable' ? needs : [],
    note: platform === 'claude-code' && action === 'enable' ? 'Claude Code asks once to approve a project .mcp.json server; its tools load on demand (tool search).' : undefined};
}
