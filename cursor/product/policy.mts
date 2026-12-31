import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import yaml from './vendor/yaml/dist/index.js';
import { digest, identifier, present, readText } from './state.mts';
import { realPath, renameWithRetry } from './fsutil.mts';
import { validateEnvironments } from './environments.mts';
import { validateAgentInputs } from './agent-inputs.mts';
import { validateLargeReads } from './large-reads.mts';

// Project: the device.yaml workspace that contains the working directory, else ORKESTRA_PROJECT.
// The hooks and the task commands (ADR-0467) resolve it the same way. The parsed file is kept while its
// text is unchanged (read only, never handed out).
const DEVICE: {source: string | null; value: unknown} = {source: null, value: null};
const inside = (parent: string, child: string) => {
  const difference = relative(resolve(parent).toLowerCase(), resolve(child).toLowerCase());
  return difference === '' || (!difference.startsWith('..') && !isAbsolute(difference));
};
export function findProject(root: string, cwd: string, env: Record<string, any> = process.env) {
  const file = join(root, 'config', 'device.yaml');
  if (present(file)) {
    const source = readText(file);
    if (DEVICE.source !== source) { DEVICE.source = source; DEVICE.value = yaml.parse(source); }
    const projects = (DEVICE.value as Record<string, any>)?.projects ?? {};
    // A workspace written through a symlink (macOS /var is /private/var) holds a cwd given as the real
    // path (a shell's, git's); the workspace is then returned in that spelling, which later checks compare.
    const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
    const matches = Object.entries(projects as Record<string, any>)
      .filter(([, value]) => typeof value?.workspace === 'string')
      .map(([name, value]) => [name, inside(value.workspace, cwd) ? value.workspace as string
        : inside(real(value.workspace), cwd) ? real(value.workspace) : null] as const)
      .filter((match): match is readonly [string, string] => match[1] !== null)
      .sort((a, b) => b[1].length - a[1].length);
    if (matches.length) return {project: identifier(matches[0][0]), workspace: matches[0][1]};
  }
  return env.ORKESTRA_PROJECT ? {project: identifier(env.ORKESTRA_PROJECT), workspace: cwd} : null;
}

export const ACTIONS: Record<string, string[]> = {
  github: ['read','push','pr_create','pr_edit','pr_comment','pr_close','pr_merge'],
  jira: ['read','issue_create','issue_edit','issue_transition','issue_comment'],
  postgresql: ['read','create','update','delete','inspect_roles','manage_roles','ddl'],
};
// The OS sandbox for local processes was removed (ADR-0371); an older configuration may still carry
// its `local` section. It granted nothing else, so it is dropped on load instead of failing the file.
// ADR-0371 `local`; ADR-0485 `integration` (turn-end commit and merge; the agent delivers by the project's rules).
const REMOVED_SECTIONS=['local','integration'];
const fields: Record<string,string[]> = {
  github:['repository','default_branch','allowed_push_branches','protected_branches','actions'],
  jira:['site','project_key','actions'],
  postgresql:['server','database','schema','environment','connection','actions'],
  standards:['branch','commit','pr_title','pr_body'],
};
export const MODES=['control','monitor'];
export const LANGUAGES=['tr','en'];
// Model defaults per platform (ADR-0403): `model` is the main agent's default; on Claude Code `effort`
// is the default and the ceiling of the main agent and its subagents, `subagent_model` the subagents' default.
export const EFFORTS=['low','medium','high','xhigh','max'];
export const MODEL_FIELDS: Record<string,string[]>={'claude-code':['model','effort','subagent_model'],cursor:['model'],antigravity:['model']};
const MODEL_NAME=/^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,127}$/;
// Loop budget gates (ADR-0358). A gate outside `enforce` is in shadow: crossing it only records a
// `limit` event. 0 turns a numeric gate off.
export const LIMIT_GATES=['rejections','idle_calls','turn_calls','turn_minutes','task_tokens'];
function validateLimits(value: unknown) {
  const limits=object(value,[...LIMIT_GATES,'enforce']);
  for (const [key,item] of Object.entries(limits)) {
    if (key==='enforce') {
      if (!Array.isArray(item) || item.some(gate=>!LIMIT_GATES.includes(gate))) throw new Error('invalid limit gate');
    } else if (!Number.isSafeInteger(item) || (item as number)<0) throw new Error('invalid limit value');
  }
}
// Built-in profile applied when the configuration file, the project entry or a field is missing.
// External writes stay closed and PostgreSQL stays read-only until a project profile opens them.
export const DEFAULT_PROFILE: Mapping=Object.freeze({
  mode:'control',
  language:'tr',
  github:{actions:{read:'allow',push:'deny',pr_create:'deny',pr_edit:'deny',pr_comment:'deny',pr_close:'deny',
    pr_merge:'deny'},allowed_push_branches:['feature/*']},
  jira:{actions:{read:'allow',issue_create:'deny',issue_edit:'deny',issue_transition:'deny',issue_comment:'deny'}},
  postgresql:{environment:'production',actions:{read:'allow',create:'deny',update:'deny',delete:'deny',
    inspect_roles:'deny',manage_roles:'deny',ddl:'deny'}},
  // Every user starts on this model (ADR-0570); the user's own `defaults` or project entry overrides it.
  models:{'claude-code':{model:'claude-opus-5-6',effort:'medium',subagent_model:'claude-opus-5-6'}},
  archive:{merge:true},
  limits:{rejections:2,idle_calls:40,turn_calls:200,turn_minutes:90,task_tokens:0,enforce:[]},
  standards:{branch:'feature/{task}-{slug}',commit:'{task}: {summary}',pr_title:'{task}: {summary}',
    pr_body:'## Özet\n{summary}\n\n## Test\n{tests}'},
});
function merge(base: Mapping, override?: Mapping): Mapping {
  const result: Mapping={...base};
  for (const [key,value] of Object.entries(override??{}))
    result[key]=value && typeof value==='object' && !Array.isArray(value) && base[key] && typeof base[key]==='object'
      && !Array.isArray(base[key]) ? merge(base[key],value) : value;
  return result;
}
type Mapping = Record<string, any>;
function object(value: unknown, allowed?: string[]): Mapping {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid configuration mapping');
  const result = value as Mapping;
  for (const key of Object.keys(result))
    if (['__proto__','constructor','prototype'].includes(key) || (allowed && !allowed.includes(key)))
      throw new Error('unknown or invalid setting: ' + key);
  return result;
}
// Each project's error names the project (`[demo]`), so a person can find the line to fix.
function within<T>(name: string, check: () => T): T {
  try { return check(); } catch (error) { throw new Error(`${(error as Error).message} [${name}]`); }
}
// Parsing costs about a millisecond per file and runs on every hook call; the long-lived hook server
// reuses the result while the file text is unchanged (a copy, so callers may change it).
const PARSED = new Map<string, {source: string; value: unknown}>();
export function parse(path: string) {
  const source = readText(path);
  const hit = PARSED.get(path);
  if (hit && hit.source === source) return structuredClone(hit.value) as any;
  const value = parseText(source);
  if (PARSED.size > 64) PARSED.clear();
  PARSED.set(path, {source, value: structuredClone(value)});
  return value;
}
// YAML 1.2 text → value; an error names its line, so the settings page can point at it.
export function parseText(source: string): any {
  if (Buffer.byteLength(source) > 1024*1024) throw new Error('configuration too large');
  const doc = yaml.parseDocument(source,{version:'1.2',uniqueKeys:true,strict:true,stringKeys:true});
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw new Error(`invalid YAML 1.2 configuration (line ${problem.linePos?.[0]?.line ?? '?'})`);
  if (doc.directives.yaml.version !== '1.2') throw new Error('invalid YAML 1.2 configuration');
  return doc.toJS({maxAliasCount:0});
}
function deviceEntry(value: unknown) {
  const device=object(value,['workspace','connections']);
  if (device.workspace!==undefined && (typeof device.workspace!=='string'||!isAbsolute(device.workspace)))
    throw new Error('workspace requires an absolute path');
  if (device.connections!==undefined)
    for (const item of Object.values(object(device.connections)))
      if (typeof item!=='string'||!/^[a-zA-Z0-9_.:-]+$/.test(item)) throw new Error('invalid credential reference');
  return device;
}
// Whole device file: every project entry, and each workspace kept apart from the data root.
export function validateDevice(data: unknown, root?: string) {
  const raw=object(data,['schema_version','projects']);
  if (raw.schema_version!==1) throw new Error('unsupported device schema');
  for (const [name,entry] of Object.entries(object(raw.projects??{}))) within(name, () => {
    identifier(name);
    const device=deviceEntry(entry);
    if (root && typeof device.workspace==='string' && (contains(device.workspace,root) || contains(root,device.workspace)))
      throw new Error('configuration and workspace must be separate');
  });
  return raw;
}
export function validateConfig(data: unknown) {
  const settings = object(data,['schema_version','projects','defaults']);
  if (settings.schema_version!==1) throw new Error('unsupported config schema version');
  settings.projects??={};
  const entries=Object.entries(object(settings.projects));
  if (settings.defaults!==undefined) entries.push(['defaults',settings.defaults]);
  for (const [name,v] of entries) within(name, () => {
    identifier(name);
    const p=object(v,['mode','imported_mode','language','allowed_models','models','limits','environments','agent_inputs','large_reads','knowledge','archive','claude',...Object.keys(fields),
      ...REMOVED_SECTIONS]);
    for (const section of REMOVED_SECTIONS) delete p[section];
    if (p.limits!==undefined) validateLimits(p.limits);
    if (p.environments!==undefined) validateEnvironments(p.environments);
    if (p.agent_inputs!==undefined) validateAgentInputs(p.agent_inputs);
    if (p.large_reads!==undefined) validateLargeReads(p.large_reads);
    // ADR-0484: the write gate of an indexed folder: warn (default), block or off.
    if (p.knowledge!==undefined) for (const [key,item] of Object.entries(object(p.knowledge,['enforce'])))
      if (key!=='enforce' || !['warn','block','off'].includes(item as string)) throw new Error('invalid setting: knowledge.' + key);
    // ADR-0528: a Claude Desktop session branch goes into the default branch and is pushed at session end (default on).
    // ADR-0592: `branch` is the local branch finished work waits on until `orkestra deliver`; `prepare` readies its tree for the tests.
    // ADR-0600: `daily` sends that branch once a day by itself; `hold` lists the git pathspecs whose change waits for the user.
    if (p.archive!==undefined) for (const [key,item] of Object.entries(object(p.archive,['merge','branch','prepare','daily','hold'])))
      if (key==='hold' ? !Array.isArray(item) || item.some(path=>typeof path!=='string' || !path.trim()) : key==='merge' || key==='daily' ? typeof item!=='boolean' : typeof item!=='string' || !item.trim() || (key==='branch' && !/^\w[\w./-]*$/.test(item))) throw new Error('invalid setting: archive.' + key);
    // ADR-0540: Claude Code features Orkestra turns off (ADR-0539) come back with `on`; only the defaults section counts.
    if (p.claude!==undefined) for (const [key,item] of Object.entries(object(p.claude,['prompt_suggestion','computer_use'])))
      if (!['on','off'].includes(item as string)) throw new Error('invalid setting: claude.' + key);
    if (p.mode!==undefined && !MODES.includes(p.mode)) throw new Error('invalid mode');
    if (p.imported_mode!==undefined && !MODES.includes(p.imported_mode)) throw new Error('invalid mode');
    if (p.language!==undefined && !LANGUAGES.includes(p.language)) throw new Error('invalid language');
    if (p.allowed_models!==undefined && (!Array.isArray(p.allowed_models)
        || p.allowed_models.some((m:unknown)=>typeof m!=='string'||!MODEL_NAME.test(m))))
      throw new Error('invalid allowed models');
    if (p.models!==undefined)
      for (const [platform,entry] of Object.entries(object(p.models,Object.keys(MODEL_FIELDS))))
        for (const [key,item] of Object.entries(object(entry,MODEL_FIELDS[platform])))
          if (key==='effort' ? !EFFORTS.includes(item as string) : typeof item!=='string'||!MODEL_NAME.test(item))
            throw new Error(`invalid model setting: models.${platform}.${key}`);
    for (const [service,keys] of Object.entries(fields)) {
      if (!Object.hasOwn(p,service)) continue;
      const config=object(p[service],keys);
      for (const [key,item] of Object.entries(config)) {
        if (key==='actions') {
          for (const [action,rule] of Object.entries(object(item,ACTIONS[service])))
            if (!['allow','deny','require_approval'].includes(rule)) throw new Error(`invalid action rule: ${service}.actions.${action}`);
        } else if (key==='allowed_push_branches') {
          if (!Array.isArray(item) || item.some(s=>typeof s!=='string'||!s||s.includes('..')))
            throw new Error(`invalid branch patterns: ${service}.${key}`);
        } else if (key==='protected_branches') {
          if (!Array.isArray(item) || item.some(s=>typeof s!=='string'||!s||s.includes('..')||s.includes('*')))
            throw new Error('invalid protected branches');
        } else if (typeof item!=='string'||!item.trim()) throw new Error(`invalid operation target: ${service}.${key}`);
      }
      if (config.repository && !/^[\w.-]+\/[\w.-]+$/.test(config.repository)) throw new Error('invalid github repository');
      if (config.site && !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(config.site)) throw new Error('invalid Jira host');
      if (config.project_key && !/^[A-Z][A-Z0-9]*$/.test(config.project_key)) throw new Error('invalid Jira project key');
    }
  });
  return settings;
}
// `allowed_push_branches` pattern test, shared by the executor and the PreToolUse hook: `*` matches
// any run of characters (slashes too), everything else is literal.
export function branchMatches(pattern: string, branch: string) {
  const escaped = pattern.split('*').map(p=>p.replace(/[|\\{}()[\]^$+?.]/g,'\\$&')).join('.*');
  return new RegExp('^'+escaped+'$').test(branch);
}
// Monitor mode is fully authorized (27.11.2026, user decision): every external action is `allow` and
// every branch, the protected ones included, takes a push. Control keeps the profile's rules.
export const MONITOR_BRANCHES=['*','main','master','dev'];
function monitorPolicy(policy: Mapping): Mapping {
  const result: Mapping={...policy};
  for (const [service,actions] of Object.entries(ACTIONS))
    result[service]={...result[service],actions:Object.fromEntries(actions.map(action=>[action,'allow']))};
  const named=typeof result.github.default_branch==='string' ? [result.github.default_branch] : [];
  result.github={...result.github,allowed_push_branches:[...new Set([...MONITOR_BRANCHES,...named])]};
  return result;
}
export function loadProfile(root: string, project: string) {
  identifier(project);
  const file=join(root,'config','orchestrator.yaml');
  const data=present(file) ? validateConfig(parse(file)) : {schema_version:1,projects:{}};
  const source=Object.hasOwn(data.projects,project) ? 'project' : 'default';
  const merged=merge(merge(DEFAULT_PROFILE,data.defaults),data.projects[project]);
  const policy=merged.mode==='monitor' ? monitorPolicy(merged) : merged;
  const path=join(root,'config','device.yaml');
  let device: Mapping={};
  if (present(path)) {
    const raw=object(parse(path),['schema_version','projects']);
    if (raw.schema_version!==1) throw new Error('unsupported device schema');
    const projects=object(raw.projects);
    device=deviceEntry(Object.hasOwn(projects,project)?projects[project]:{});
  }
  // Repository and workspace content is data: a configuration root that the workspace contains,
  // or that contains the workspace, would let the agent's tools rewrite their own authority.
  if (typeof device.workspace==='string' && (contains(device.workspace,root) || contains(root,device.workspace)))
    throw new Error('configuration and workspace must be separate');
  return {project,policy,device,source,revision:digest({policy,device}),authority_scope:'orchestrator_only',
    coverage:COVERAGE};
}

// What this product can and cannot enforce; shown verbatim by the profile command.
export const COVERAGE=Object.freeze({
  summary:'yalnız orkestratör işlemleri denetleniyor',
  orchestrator_operations:'denetlenir',
  local_processes:'denetlenemez: yerel süreçler kullanıcının yetkisiyle çalışır; hook kapıları yalnız komutu süzer',
  platform_native_tools:'denetlenemez: CLI ya da IDE oturumunun kendi araçları',
  ide_authorized_tools:'denetlenemez: kullanıcının IDE oturumunda ayrıca yetkilendirdiği araçlar',
});
export function contains(parent: string, child: string): boolean {
  const a=resolve(parent).toLowerCase(), b=resolve(child).toLowerCase();
  const difference=relative(a,b);
  if (difference==='' || (!difference.startsWith('..') && !isAbsolute(difference))) return true;
  const [p, c]=[realPath(parent), realPath(child)];   // the same folder through a symlink (ADR-0507)
  return (p!==resolve(parent) || c!==resolve(child)) && contains(p, c);
}

// Credential values never live in configuration, events, archives or argv: device.yaml holds a
// reference, resolved at the transport boundary into a Secret that refuses to serialize.
export class Secret {
  #value: string;
  constructor(value: string) {
    if (typeof value!=='string' || !value) throw new Error('empty credential');
    this.#value=value;
    Object.freeze(this);
  }
  reveal() {return this.#value;}
  toJSON() {return '[redacted]';}
  toString() {return '[redacted]';}
  [Symbol.for('nodejs.util.inspect.custom')]() {return 'Secret([redacted])';}
}
export type CredentialReference =
  {kind:'wincred'; target:string} | {kind:'folder'; service:string; file:string; key:string};
const NAME=/^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$/;
export function credentialReference(value: string): CredentialReference {
  const [kind,...parts]=String(value).split(':');
  if (kind==='wincred' && parts.length>=1 && /^[A-Za-z0-9_.:-]{1,256}$/.test(parts.join(':')))
    return {kind,target:parts.join(':')};
  if (kind==='folder' && parts.length===3 && NAME.test(parts[0]) && NAME.test(parts[1])
      && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(parts[2]))
    return {kind,service:parts[0],file:parts[1],key:parts[2]};
  throw new Error('invalid credential reference');
}
export type CredentialSources = {folderRoot?: string; wincred?: (target: string)=>Promise<string>};
export function defaultCredentialFolder() {return join(homedir(),'.orkestra','credentials');}

export async function resolveCredential(profile: {device: Mapping}, connection: string, sources: CredentialSources={}) {
  const connections=profile.device?.connections;
  if (!connections || !Object.hasOwn(connections,connection)) throw new Error('unknown credential connection');
  const reference=credentialReference(connections[connection]);
  if (reference.kind==='wincred') return new Secret(await (sources.wincred??readWindowsCredential)(reference.target));
  const root=realpathSync(sources.folderRoot??defaultCredentialFolder());
  const path=realpathSync(join(root,reference.service,reference.file+'.env'));
  if (!contains(root,path) || path===root) throw new Error('credential outside folder');
  for (const raw of readFileSync(path,'utf8').split(/\r?\n/)) {
    const line=raw.trim().replace(/^export\s+/,'');
    const at=line.indexOf('=');
    if (!line || line.startsWith('#') || at<1 || line.slice(0,at).trim()!==reference.key) continue;
    let value=line.slice(at+1).trim();
    if (value.length>=2 && (value[0]==='"'||value[0]==="'") && value.endsWith(value[0])) value=value.slice(1,-1);
    return new Secret(value);
  }
  throw new Error('credential key not found');
}

// Windows Credential Manager (generic credential). The target travels in the helper's environment
// and the value returns on its stdout pipe; neither appears in argv or in error messages.
const CREDREAD=`$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class OrkestraCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct CREDENTIAL { public uint Flags; public uint Type;
    public string TargetName; public string Comment; public long LastWritten; public uint CredentialBlobSize;
    public IntPtr CredentialBlob; public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);
  public static string Read(string target) {
    IntPtr pointer;
    if (!CredReadW(target, 1, 0, out pointer)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL));
      var bytes = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, bytes, 0, bytes.Length);
      return Convert.ToBase64String(bytes);
    } finally { CredFree(pointer); }
  }
}
'@
$value=[OrkestraCredential]::Read($env:ORKESTRA_CREDENTIAL_TARGET)
if ($value -eq $null) { exit 3 }
[Console]::Out.Write($value)`;
export function credentialHelper(target: string) {
  const system=process.env.SystemRoot??'C:\\Windows';
  return {file:join(system,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    args:['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',
      Buffer.from(CREDREAD,'utf16le').toString('base64')],
    env:{SystemRoot:system,ORKESTRA_CREDENTIAL_TARGET:target}};
}
export async function readWindowsCredential(target: string): Promise<string> {
  if (process.platform!=='win32') throw new Error('Windows Credential Manager unavailable');
  const helper=credentialHelper(target);
  const result=await new Promise<{code:number|null,stdout:string}>((done,fail)=>{
    execFile(helper.file,helper.args,{env:helper.env,windowsHide:true,timeout:30000,maxBuffer:1<<20},
      (error,stdout)=>{
        if (error && typeof (error as any).code!=='number') fail(new Error('credential helper failed'));
        else done({code:error?(error as any).code:0,stdout});
      });
  });
  if (result.code===3) throw new Error('credential not found');
  if (result.code!==0 || !result.stdout) throw new Error('credential helper failed');
  const bytes=Buffer.from(result.stdout.trim(),'base64');
  // Generic credentials written by cmdkey and the Windows UI are UTF-16LE.
  const text=bytes.length%2===0 && bytes.length>1 && bytes[1]===0 ? bytes.toString('utf16le') : bytes.toString('utf8');
  return text;
}
export function atomic(path: string, content: string) {
  const temporary=join(dirname(path),'.'+randomUUID()+'.tmp');
  try {
    writeFileSync(temporary,content,{flag:'wx',flush:true});
    renameWithRetry(temporary,path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
// `settings-set PROJECT.PATH VALUE`: one validated change, written atomically. The agent runs it only
// when the user asked for it in that turn (the platform hook checks the turn); direct edits of the
// configuration files by the agent are denied by the hook, while the user may edit them freely.
export function settingValue(raw: string): unknown {
  const text=String(raw??'').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  // A boolean setting (archive.merge false) written as the text "false" failed validation.
  if (text === 'true' || text === 'false') return text === 'true';
  return text;
}
export function setSetting(root: string, key: string, raw: string) {
  const path=join(root,'config','orchestrator.yaml');
  const parts=String(key??'').split('.');
  if (parts.length<2 || parts.some(part=>!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(part)))
    throw new Error('setting key must be PROJECT.FIELD[.FIELD]');
  // A removed section is dropped on load: writing one returned success and the value was gone.
  if (REMOVED_SECTIONS.includes(parts[1])) throw new Error('removed setting: '+parts[1]);
  const current=existsSync(path)?validateConfig(parse(path)):{schema_version:1,projects:{}};
  const next=JSON.parse(JSON.stringify(current));
  next.projects??={};
  let node: Mapping=parts[0]==='defaults' ? (next.defaults??={}) : (next.projects[identifier(parts[0])]??={});
  for (const part of parts.slice(1,-1)) node=(node[part]??={});
  // A limit is a number; every other setting is text, a list or a boolean.
  const value=parts.at(-2)==='limits' && /^\d+$/.test(String(raw).trim()) ? Number(raw) : settingValue(raw);
  const previous=node[parts.at(-1)!];
  node[parts.at(-1)!]=value;
  validateConfig(next);
  mkdirSync(dirname(path),{recursive:true});
  atomic(path,yaml.stringify(next));
  return {path,key,previous:previous??null,value};
}
// `settings-remove PROJECT[.FIELD]`: a whole project entry or one field; `settings-import` only adds (ADR-0575).
export function removeSetting(root: string, key: string) {
  const path=join(root,'config','orchestrator.yaml');
  const parts=String(key??'').split('.'), last=parts.at(-1)!;
  const next=JSON.parse(JSON.stringify(existsSync(path)?validateConfig(parse(path)):{schema_version:1,projects:{}}));
  let node: any=parts[0]==='defaults' ? next : next.projects;
  for (const part of parts.slice(0,-1)) node=node && Object.hasOwn(node,part) ? node[part] : undefined;
  if (!node || typeof node!=='object' || !Object.hasOwn(node,last)) throw new Error('setting not found: '+key);
  const previous=node[last];
  delete node[last];
  validateConfig(next);
  atomic(path,yaml.stringify(next));
  return {path,key,previous};
}
// `workspace set PROJECT FOLDER`: this machine's folder of a project in device.yaml, the device twin of
// `settings-set` (the user hand-edited the file and an indent error kept it from saving). The folder must
// exist and the project must be defined in orchestrator.yaml; the file is rewritten in one layout
// (comments stay) and written atomically.
export function setWorkspace(root: string, project: string, folder: string) {
  identifier(project);
  let text=String(folder??'').trim();
  if (text==='~' || /^~[\\/]/.test(text)) text=join(homedir(),text.slice(1));
  if (!text) throw new Error('workspace folder required');
  const workspace=resolve(text);
  if (!existsSync(workspace) || !statSync(workspace).isDirectory()) throw new Error('workspace folder not found: '+workspace);
  const config=join(root,'config','orchestrator.yaml');
  const projects=present(config) ? validateConfig(parse(config)).projects : {};
  if (!Object.hasOwn(projects,project)) throw new Error('project not in orchestrator.yaml: '+project);
  const path=join(root,'config','device.yaml');
  const source=present(path) ? readText(path) : 'schema_version: 1\nprojects: {}\n';
  validateDevice(parseText(source),root);
  const document=yaml.parseDocument(source,{version:'1.2',uniqueKeys:true,strict:true,stringKeys:true});
  const previous=document.getIn(['projects',project,'workspace']) ?? null;
  if (!yaml.isMap(document.get('projects'))) document.set('projects',document.createNode({}));
  document.setIn(['projects',project,'workspace'],workspace);
  // One layout: block mappings, plain scalars where YAML allows, two-space indent, no folded lines,
  // whatever the hand-edited text used.
  yaml.visit(document,{Map:(_key,node)=>{node.flow=false;},Scalar:(_key,node)=>{node.type=undefined;}});
  const next=document.toString({indent:2,lineWidth:0});
  validateDevice(parseText(next),root);
  mkdirSync(dirname(path),{recursive:true});
  atomic(path,next);
  return {path,project,previous,workspace};
}
// Import lock with owner PID and time. A lock whose process is gone, or older than ten minutes, is
// stale (the importer was killed) and is recovered; a live, recent lock refuses the import.
export const IMPORT_LOCK_MS=10*60*1000;
function takeLock(lock: string) {
  const body=()=>JSON.stringify({pid:process.pid,at:Date.now()});
  try {writeFileSync(lock,body(),{flag:'wx'});return;}
  catch(error) {if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;}
  let owner: Mapping={};
  try {owner=JSON.parse(readFileSync(lock,'utf8'));} catch {owner={};}
  // Unknown owner (empty or foreign lock, or one being written): treated as alive, aged by mtime.
  let alive=true;
  if (Number.isSafeInteger(owner.pid) && owner.pid>0) {
    try {process.kill(owner.pid,0);}
    catch(error) {alive=(error as NodeJS.ErrnoException).code==='EPERM';}
  }
  const at=Number.isFinite(owner.at) ? owner.at : statSync(lock).mtimeMs;
  const fresh=Date.now()-at<IMPORT_LOCK_MS;
  if (alive && fresh) throw new Error('settings import in progress');
  unlinkSync(lock);
  writeFileSync(lock,body(),{flag:'wx'});
}
export function configCommand(root: string, command: string, file?: string, apply=false) {
  const path=join(root,'config','orchestrator.yaml');
  if (command==='settings-path') return {path};
  const empty={schema_version:1,projects:{}};
  if (command==='init') {
    mkdirSync(dirname(path),{recursive:true});
    try {writeFileSync(path,yaml.stringify(empty),{flag:'wx',flush:true});return {path,created:true};}
    catch(error) {if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error;return {path,created:false};}
  }
  if (!file) throw new Error('settings file required');
  if (command==='settings-export') {
    writeFileSync(file,yaml.stringify(validateConfig(parse(path))),{flag:'wx',flush:true});
    return {path:file};
  }
  if (command!=='settings-import') throw new Error('unsupported settings command');
  const incoming=validateConfig(parse(file));
  const old=existsSync(path)?validateConfig(parse(path)):empty;
  const conflicts=Object.keys(incoming.projects).filter(key=>Object.hasOwn(old.projects,key)).sort();
  const additions=Object.fromEntries(Object.entries(incoming.projects)
    .filter(([key])=>!Object.hasOwn(old.projects,key))
    // Imported projects start in control; the requested mode is kept apart for the user to switch.
    .map(([key,value])=>[key,{...(value as Mapping),mode:'control',
      ...((value as Mapping).mode && (value as Mapping).mode!=='control' ? {imported_mode:(value as Mapping).mode} : {})}]));
  if (apply) {
    mkdirSync(dirname(path),{recursive:true});
    const lock=path+'.import';
    takeLock(lock);
    try {
      const current=existsSync(path)?validateConfig(parse(path)):empty;
      if (digest(current)!==digest(old)) throw new Error('settings changed during import');
      atomic(path,yaml.stringify({...old,projects:{...old.projects,...additions}}));
    } finally {unlinkSync(lock);}
  }
  return {added:Object.keys(additions).sort(),conflicts,applied:apply};
}

