// Moving from the Orkestra plugin to v11 (ADR-0354): the plugin keeps keys in
// <credential folder>/<service>/<file>.env; v11 reads them through `folder:` references in
// device.yaml. This maps names to references. It reads only the part before `=` on each line;
// values are never kept, returned, logged or written.
import {existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, join, relative} from 'node:path';
import yaml from './vendor/yaml/dist/index.js';
import {ACTIONS, atomic, credentialReference, defaultCredentialFolder, parse} from './policy.mts';
import {identifier} from './state.mts';

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const FILE = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$/;
// A service file with exactly one key of this shape also gets the service's own connection name
// (`jira`, `github`, ...), which is what v11 connectors resolve.
const SECRET_KEY = /(TOKEN|PAT|PASSWORD|SECRET|API_KEY)$/;

function keyNames(path: string) {
  const names: string[] = [];
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim().replace(/^export\s+/, '');
    const at = line.indexOf('=');
    if (!line || line.startsWith('#') || at < 1) continue;
    const name = line.slice(0, at).trim();
    if (KEY.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

export type MigrationOptions = {from: string; project: string; apply?: boolean; folderRoot?: string};
export function migrate(root: string, options: MigrationOptions) {
  const project = identifier(options.project);
  const credentialRoot = realpathSync(options.folderRoot ?? defaultCredentialFolder());
  if (!options.from || !existsSync(options.from) || !statSync(options.from).isDirectory())
    throw new Error('credential folder required');
  const from = realpathSync(options.from);
  // v11 resolves folder references only below the credential root, one level deep.
  if (relative(credentialRoot, dirname(from)) !== '') throw new Error('folder must sit directly in ' + credentialRoot);
  const service = basename(from);
  const proposed: Record<string, string> = {};
  for (const name of readdirSync(from).filter(name => name.toLowerCase().endsWith('.env')).sort()) {
    const file = name.slice(0, -4);
    if (!FILE.test(file) || !statSync(join(from, name)).isFile()) continue;
    const keys = keyNames(join(from, name));
    for (const key of keys) {
      const reference = `folder:${service}:${file}:${key}`;
      credentialReference(reference); // same validation v11 applies when it resolves the reference
      proposed[`${file}.${key}`] = reference;
    }
    const secrets = keys.filter(key => SECRET_KEY.test(key));
    if (Object.hasOwn(ACTIONS, file) && secrets.length === 1) proposed[file] = `folder:${service}:${file}:${secrets[0]}`;
  }
  const path = join(root, 'config', 'device.yaml');
  const device = existsSync(path) ? parse(path) : {schema_version: 1, projects: {}};
  if (device?.schema_version !== 1) throw new Error('unsupported device schema');
  device.projects ??= {};
  const entry = device.projects[project] ??= {};
  const current: Record<string, string> = entry.connections ?? {};
  const added: string[] = [], unchanged: string[] = [], conflicts: string[] = [];
  for (const [name, reference] of Object.entries(proposed)) {
    if (!Object.hasOwn(current, name)) added.push(name);
    else if (current[name] === reference) unchanged.push(name);
    else conflicts.push(name);
  }
  if (options.apply && added.length) {
    entry.connections = {...current, ...Object.fromEntries(added.map(name => [name, proposed[name]]))};
    mkdirSync(dirname(path), {recursive: true});
    atomic(path, yaml.stringify(device));
  }
  return {path, project, service, applied: !!options.apply && added.length > 0,
    references: Object.fromEntries(added.map(name => [name, proposed[name]])), added, unchanged, conflicts,
    not_migrated: ['oto_commit', 'iş defteri', 'projeye özgü kapılar: eklenti v11 ile yan yana açık kalır']};
}
