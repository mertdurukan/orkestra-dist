import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeViews } from './views.mts';
import { renameWithRetry } from './fsutil.mts';

// Supported platforms. Any model the profile allows may run on any platform (no fixed family).
export const PLATFORMS: Record<string, string> = {'claude-code':'Claude Code', cursor:'Cursor', antigravity:'Antigravity'};

// Data root outside AppData (ADR-0376): the Claude desktop app is an MSIX package, and Windows redirects
// AppData writes of its processes (hooks, hook server) to a per-package copy, so the app and a terminal
// read different settings, tasks and locks. The home folder is not redirected.
// ORKESTRA_HOME gives a child process its own data root without moving its home folder: a live
// measurement keeps Claude Code's sign-in (USERPROFILE) and still never reads the user's settings.
export function homeRoot(env: NodeJS.ProcessEnv = process.env) {
  if (env.ORKESTRA_HOME && isAbsolute(env.ORKESTRA_HOME)) return env.ORKESTRA_HOME;
  const home = env.USERPROFILE || env.HOME;
  if (!home || !isAbsolute(home)) throw new Error('absolute USERPROFILE or HOME required');
  return join(home, '.orkestra');
}
// A user may keep the data elsewhere (`settings-location`): the home root then holds `location.json`
// naming the chosen folder. A file and not an environment variable: apps started from the macOS Dock
// or the Windows Start menu do not see variables set in a shell profile.
export const LOCATION_FILE = 'location.json';
export type RootInfo = {root: string; source: 'home' | 'location'; home: string; pointer: string};
export function rootInfo(env: NodeJS.ProcessEnv = process.env): RootInfo {
  const home = homeRoot(env), pointer = join(home, LOCATION_FILE);
  if (!present(pointer)) return {root: home, source: 'home', home, pointer};
  let chosen: unknown;
  try { chosen = JSON.parse(readText(pointer)).root; } catch { throw new Error('unreadable location file: ' + pointer); }
  if (typeof chosen !== 'string' || !isAbsolute(chosen)) throw new Error('location file needs an absolute root: ' + pointer);
  return {root: chosen, source: 'location', home, pointer};
}
export function rootPath(env: NodeJS.ProcessEnv = process.env) {
  return rootInfo(env).root;
}
// Self-update (ADR-0406): downloaded products live outside AppData (the packaged Claude desktop app redirects it).
export const runtimeRoot = (env: NodeJS.ProcessEnv = process.env) => env.ORKESTRA_RUNTIME || join(homedir(), '.orkestra', 'runtime');
// The root before ADR-0376. Platform packages stay installed here: they are only read, never redirected.
export function legacyRoot(env: NodeJS.ProcessEnv = process.env) {
  const base = env.LOCALAPPDATA;
  return base && isAbsolute(base) ? join(base, 'Orkestra') : null;
}

export function identifier(value: string) {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(value)) throw new Error('invalid identifier');
  return value;
}
// Model names as the platforms report them, e.g. `claude-opus-5-6`, `claude-opus-5-6-medium`, `gemini-3-pro`,
// with an optional bracket suffix: Claude Code `[1m]`, Cursor's context choice `[context=256k]` (live 27.11.2026).
export const UNKNOWN_MODEL = 'unknown';
// A model listed in `allowed_models` also allows its platform variants: Cursor's context choice
// travels as a `[context=…]` suffix (`gemini-4-neon-medium[context=300k]`), which no list entry carries.
export function modelAllowed(allowed: unknown, model: string) {
  return !Array.isArray(allowed) || !allowed.length || allowed.includes(model) || allowed.includes(model.replace(/\[[^\]]*\]$/, ''));
}
export function modelName(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._:/()-]{0,127}(?:\[[A-Za-z0-9=._-]{1,32}\])?$/.test(value.trim())) throw new Error('model name required');
  return value.trim();
}

// Small files read on every hook call (configuration, hook session state). On Windows opening a file
// costs about 0.5 ms and a stat about 0.01 ms, so the text is kept while the file's stat is unchanged.
const TEXTS = new Map<string, {stamp: string; text: string}>();
const stamp = (path: string) => {
  const info = statSync(path, {bigint: true});
  return info.mtimeNs + ':' + info.ctimeNs + ':' + info.size + ':' + info.ino;
};
// `existsSync` goes through access() and costs about three stats on Windows.
export const present = (path: string) => !!statSync(path, {throwIfNoEntry: false});
export function readText(path: string) {
  const now = stamp(path), hit = TEXTS.get(path);
  if (hit && hit.stamp === now) return hit.text;
  const text = readFileSync(path, 'utf8');
  if (TEXTS.size > 256) TEXTS.clear();
  TEXTS.set(path, {stamp: now, text});
  return text;
}
// Whole or not at all: a hook in another process that read a half-written state began with an empty one and saved it.
export function writeText(path: string, text: string) {
  const temporary = path + '.' + process.pid + '.tmp';
  try { writeFileSync(temporary, text); renameWithRetry(temporary, path); }
  catch (error) { rmSync(temporary, {force: true}); throw error; }
  TEXTS.set(path, {stamp: stamp(path), text});
}

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item)).digest('hex');
}

export function redact(text: string) {
  return text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\r\n]*PRIVATE KEY-----/g, '[redacted]')
    .replace(/\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{8,}/gi, '[redacted]')
    .replace(/\b(?:password|passwd|token|secret|api[_ -]?key)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '[redacted]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16}|xox[abpr]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})\b/g, '[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/gi, '[redacted]')
    .replace(/\b[A-Z0-9]+(?:_[A-Z0-9]+)*_(?:SECRET|PASSWORD|TOKEN)(?:_[A-Z0-9]+)+\b/g, '[redacted]');
}
// Masking at every persistence boundary (task row, event, view, archive): each string is redacted
// before it is written, so a secret that reached a field anyhow never lands on disk.
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map(redactDeep) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)])) as T;
  return value;
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function nonempty(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('nonempty text required');
  return redact(value);
}

type Bag = Record<string, any>;
export type Task = {
  id: string; short: string; title: string; platform: string; project: string; model: string; models: string[];
  surface: string; status: string; criteria: string[]; checkpoint: string | null;
  revision: string; plan_revision: number; targets: Bag; device_revision: string; workspace?: string;
  mode: string; phase: 'analysis'|'execution';
  summary: Record<string,string>; standards: Bag; started_at: number; approved_at?: number; closed_at?: number;
  tokens: number | null; rejections: number; scope?: string[]; language: string;
  // ADR-0365: tasks started after it treat an empty scope in stage 2 as a breach (absent: unrestricted).
  scope_strict?: boolean;
  // ADR-0365 S3: a finding's parent task. The start commit: the handoff lists the changes since it.
  // Tasks from before ADR-0369 may still carry evidence, reviews, red, files, critical and bug; nothing reads them.
  parent?: string; base_commit?: string | null;
  // Loop budget snapshot of the profile (ADR-0358); absent on tasks started before it: no limits.
  limits?: Bag | null; paused_reason?: string; revision_rejections?: number; token_base?: number;
  // ADR-0469: the agreed scope brief (problem, current state, out of scope, risks, assumptions); it goes
  // back into the context with the task after a compaction.
  brief?: string;
  // ADR-0552: the chat that started or last resumed it; hooks of other chats do not see it. Absent: every chat.
  session?: string;
};
export const BRIEF_CHARS = 4000;
export function briefText(value: unknown) {
  const text = nonempty(value).trim();
  if (text.length > BRIEF_CHARS) throw new Error('brief must be at most ' + BRIEF_CHARS + ' characters');
  return text;
}
// A budget gate outside the task's `limits.enforce` list is in shadow: crossing it only records an event.
export function limitMode(task: {limits?: Bag | null}, gate: string): 'enforce'|'shadow' {
  return Array.isArray(task.limits?.enforce) && task.limits!.enforce.includes(gate) ? 'enforce' : 'shadow';
}
// Write area: workspace-relative path prefixes. Empty means the scope gate is off.
export function scopeEntries(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('scope must be a list of relative paths');
  return value.map(item => {
    const entry = nonempty(item).trim().replaceAll('\\','/').replace(/^\.\//,'').replace(/\/\*\*$|\/\*$|\/$/,'');
    if (!entry || isAbsolute(entry) || /^[a-z]:/i.test(entry) || entry.split('/').includes('..'))
      throw new Error('scope entries must be workspace-relative paths');
    return entry;
  });
}
export const MODES = ['control','monitor'];
// Stage 2 of control mode, and a `require_approval` external operation, start only with one of
// the user's approval words in that turn.
export const APPROVAL_WORDS = ['onay','onaylıyorum','onaylandı','yap','devam','plan sağlam','approve','approved'];
export function approvalWord(text: unknown) {
  if (typeof text !== 'string') return false;
  const value = ' ' + text.toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim() + ' ';
  return APPROVAL_WORDS.some(word => value.includes(' ' + word + ' '));
}
// Shadow scope gates (ADR-0365 S6) and the observed-task count S7 asks for before `ihlal`.
// ADR-0369: the unmapped-change close gate went with the criterion file bindings.
export const SCOPE_GATES = ['scope_shell','scope_tool'];
export const SCOPE_REVIEW_MIN_TASKS = 20;
export const SUMMARY_FIELDS =['istek','teshis','sonuc','kalan'];
// Proof fields of tasks from before ADR-0369: kept on disk, never copied to a new task.
const LEGACY_PROOF = ['evidence','reviews','red','files','critical','bug'];
const FINDING_BLOCKED = new Set(['approve','replan','close']);
const ANALYSIS_BLOCKED = new Set(['close']);
// The start commit; a repository without commits starts from git's empty tree; outside git: null.
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export function headCommit(workspace: unknown) {
  if (typeof workspace !== 'string' || !workspace) return null;
  const run = (args: string[]) => spawnSync('git', args, {cwd:workspace, encoding:'utf8', windowsHide:true, timeout:10000});
  const head = run(['rev-parse','--verify','-q','HEAD']);
  if (head.status === 0) return head.stdout.trim();
  return run(['rev-parse','--git-dir']).status === 0 ? EMPTY_TREE : null;
}
const SHORT = /^I-(\d{1,9})$/i;

export class Store {
  db: DatabaseSync;
  directory: string;
  root: string;
  constructor(root: string, publicPlatform: string, publicProject: string) {
    if (!Object.hasOwn(PLATFORMS, publicPlatform)) throw new Error('unsupported platform');
    this.root = root;
    this.directory = join(root, 'state', publicPlatform, identifier(publicProject));
    mkdirSync(this.directory, {recursive:true});
    this.db = new DatabaseSync(join(this.directory, 'task-v1.sqlite3'));
    this.db.exec('PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL');
    transaction(this.db, () => {
      const {user_version} = this.db.prepare('PRAGMA user_version').get()!;
      if (user_version === 2) return;
      if (user_version !== 0 && user_version !== 1) throw new Error('unsupported task database version');
      if (user_version === 0) this.db.exec(`
        CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE events(seq INTEGER PRIMARY KEY, task TEXT NOT NULL, kind TEXT NOT NULL,
          data TEXT NOT NULL, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE archives(seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL,
          status TEXT NOT NULL);
        CREATE TABLE operations(id TEXT PRIMARY KEY, task TEXT NOT NULL, status TEXT NOT NULL,
          revision TEXT NOT NULL, receipt TEXT);
        CREATE TABLE approvals(id TEXT PRIMARY KEY, revision TEXT NOT NULL);
      `);
      // Version 2: short user-facing identifiers (I-nnn) next to the internal UUID.
      this.db.exec('CREATE TABLE aliases(seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL UNIQUE)');
      const rows = this.db.prepare('SELECT id,data FROM tasks').all()
        .map(row => ({id:String(row.id), started:Number(JSON.parse(String(row.data)).started_at ?? 0)}))
        .sort((a,b) => a.started-b.started);
      for (const row of rows) this.db.prepare('INSERT INTO aliases(task) VALUES(?)').run(row.id);
      this.db.exec('PRAGMA user_version=2');
    });
    // No version bump: an older build sharing this data root ignores the table (ADR-0394).
    this.db.exec('CREATE TABLE IF NOT EXISTS compensations(id TEXT PRIMARY KEY, operation TEXT NOT NULL)');
    this.platform = publicPlatform;
    this.project = publicProject;
  }
  platform: string;
  project: string;
  close() { this.db.close(); }

  // Accepts the internal UUID or the short `I-nnn` identifier.
  resolve(ref: string): string {
    const short = SHORT.exec(String(ref ?? '').trim());
    if (!short) return String(ref);
    const row = this.db.prepare('SELECT task FROM aliases WHERE seq=?').get(Number(short[1]));
    if (!row) throw new Error('task does not belong to this platform and project');
    return String(row.task);
  }
  shortOf(id: string) {
    const row = this.db.prepare('SELECT seq FROM aliases WHERE task=?').get(id);
    return row ? 'I-' + String(row.seq).padStart(3, '0') : null;
  }
  task(ref: string): Task {
    const id = this.resolve(ref);
    const row = this.db.prepare('SELECT data FROM tasks WHERE id=?').get(id);
    if (!row) throw new Error('task does not belong to this platform and project');
    const task = JSON.parse(String(row.data));
    task.short ??= this.shortOf(id);
    return task;
  }
  event(id: string, kind: string, value: Bag) {
    this.db.prepare('INSERT INTO events(task,kind,data) VALUES(?,?,?)').run(id,kind,JSON.stringify(redactDeep(value)));
  }
  // The newest `limit` payloads of one event kind across the project's tasks (handoff calibration).
  recent(kind: string, limit = 20): Bag[] {
    return this.db.prepare('SELECT data FROM events WHERE kind=? ORDER BY seq DESC LIMIT ?').all(kind, limit)
      .map(row => { try { return JSON.parse(String(row.data)); } catch { return {}; } });
  }
  save(task: Task, insert = false) {
    const data = JSON.stringify(redactDeep(task));
    if (insert) this.db.prepare('INSERT INTO tasks VALUES(?,?)').run(task.id, data);
    else this.db.prepare('UPDATE tasks SET data=? WHERE id=?').run(data, task.id);
  }
  views(id: string) {
    writeViews(join(this.directory, 'tasks'), this.status(id));
  }
  start(input: Bag) {
    const { profile, surface } = input;
    const model = modelName(input.model);
    if (!modelAllowed(profile.policy.allowed_models, model))
      throw new Error('model not allowed by project profile');
    if (profile.project !== this.project) throw new Error('profile project mismatch');
    if (!Array.isArray(input.criteria) || !input.criteria.length) throw new Error('at least one criterion is required');
    const mode = profile.policy.mode ?? 'control';
    if (!MODES.includes(mode)) throw new Error('invalid mode');
    const title = nonempty(input.title), criteria = input.criteria.map(nonempty);
    const brief = input.brief === undefined ? undefined : briefText(input.brief);
    const task: Task = {id:randomUUID().replaceAll('-',''), short:'', platform:this.platform, project:this.project,
      mode, phase:mode==='monitor' ? 'execution' : 'analysis',
      summary:{istek:[title,...criteria].join(' | '),teshis:'',sonuc:'',kalan:''},
      standards:profile.policy.standards ?? {}, started_at:Date.now(), tokens:null, rejections:0,
      model, models:[model], surface, title, criteria, ...(brief ? {brief} : {}), ...(input.session ? {session:String(input.session)} : {}), status:'open', scope:scopeEntries(input.scope), scope_strict:true,
      language:profile.policy.language ?? 'tr', limits:profile.policy.limits ?? null, revision_rejections:0,
      checkpoint:null, revision:profile.revision, plan_revision:1,
      device_revision:digest(profile.device), workspace:profile.device.workspace,
      base_commit:headCommit(profile.device.workspace),
      targets:Object.fromEntries(Object.entries(profile.policy).filter(([k,v]) => !['standards','allowed_models','limits'].includes(k) && v && typeof v === 'object')
        .map(([k,v]) => [k, Object.fromEntries(Object.entries(v as Bag).filter(([field])=>field!=='actions'))]))};
    const created = transaction(this.db, () => {
      const seq = Number(this.db.prepare('INSERT INTO aliases(task) VALUES(?)').run(task.id).lastInsertRowid);
      task.short = 'I-' + String(seq).padStart(3, '0');
      this.save(task, true);
      this.event(task.id,'start',{revision:task.revision,plan_revision:1});
      return task;
    });
    this.views(created.id);
    return redactDeep(created);
  }
  status(ref: string) {
    const id = this.resolve(ref);
    const task = this.task(id);
    const events = this.db.prepare('SELECT seq,kind,data,at FROM events WHERE task=? ORDER BY seq').all(id)
      .map(row => ({...row,data:JSON.parse(String(row.data))}));
    return {...task,events,views:{
      current:{status:task.status,phase:task.phase,checkpoint:task.checkpoint, plan_revision:task.plan_revision,
        diagnosis:task.summary?.teshis || null},
      plan:task.criteria,summary:task.summary}};
  }
  // Finding channel (ADR-0365 S3): out-of-scope work is recorded as an open side task linked to its
  // parent. It runs in stage 1 too and leaves the parent's scope and criteria untouched.
  finding(ref: string, input: {title?: unknown; note?: unknown}) {
    const created = transaction(this.db, () => {
      // A finding seen while looking at a finding belongs to the same root task.
      let parent = this.task(this.resolve(ref));
      if (parent.parent) parent = this.task(parent.parent);
      if (['closed','cancelled'].includes(parent.status)) throw new Error('task is terminal');
      const title = nonempty(input.title), note = nonempty(input.note);
      const task: Task = {...parent, id:randomUUID().replaceAll('-',''), short:'', parent:parent.id, title, criteria:[note],
        status:'open', phase:'analysis', scope:[], scope_strict:true,
        summary:{istek:title+' | '+note,teshis:'',sonuc:'',kalan:''}, started_at:Date.now(), tokens:null,
        rejections:0, revision_rejections:0, checkpoint:null, plan_revision:1};
      for (const key of ['approved_at','closed_at','paused_reason','token_base','base_commit',
        ...LEGACY_PROOF] as const) delete (task as Bag)[key];
      const seq = Number(this.db.prepare('INSERT INTO aliases(task) VALUES(?)').run(task.id).lastInsertRowid);
      task.short = 'I-' + String(seq).padStart(3, '0');
      this.save(task, true);
      this.event(task.id,'start',{revision:task.revision,plan_revision:1,parent:parent.id});
      this.event(parent.id,'finding',{child:task.id,short:task.short,title});
      return task;
    });
    this.views(created.id);
    return redactDeep(created);
  }
  // The newest open or paused task: what platform hooks gate and record against. Side tasks never are.
  // ADR-0552: with a session, a task bound to another chat is not this chat's (an unbound one still is).
  active(session?: string): Task | null {
    const rows = this.db.prepare('SELECT data FROM tasks').all().map(row => JSON.parse(String(row.data)) as Task)
      .filter(task => !task.parent && (task.status === 'open' || task.status === 'paused')
        && (!session || !task.session || task.session === session));
    return rows.sort((a,b) => (b.started_at ?? 0)-(a.started_at ?? 0))[0] ?? null;
  }
  pending(id: string) {
    return !!this.db.prepare("SELECT 1 FROM operations WHERE task=? AND status IN ('intent','dispatching','uncertain')").get(id);
  }
  update(ref: string, action: string, value: Bag) {
    const id = this.resolve(ref);
    const result = transaction(this.db, () => {
      const task = this.task(id);
      if (['closed','cancelled'].includes(task.status)) throw new Error('task is terminal');
      if (value.revision !== undefined && String(task.plan_revision) !== value.revision) throw new Error('plan revision changed');
      // A finding is recorded work for later (ADR-0365 S3): no hook gates it, so it never runs stage 2.
      if (task.parent && FINDING_BLOCKED.has(action))
        throw new Error('a finding is a record, not work: start it as its own task and cancel the finding');
      if (task.status === 'paused' && !['resume','cancel','model','usage','checkpoint'].includes(action))
        throw new Error('task is paused');
      if (task.phase === 'analysis' && ANALYSIS_BLOCKED.has(action))
        throw new Error('plan approval required: stage 1 allows analysis, plan and questions only');
      switch (action) {
        case 'approve': {
          if (task.phase !== 'analysis') throw new Error('task is already in stage 2');
          if (!APPROVAL_WORDS.includes(String(value.note ?? '').trim().toLocaleLowerCase('tr'))) throw new Error('stage 2 starts only with: '+APPROVAL_WORDS.join(', '));
          task.phase = 'execution'; task.approved_at = Date.now(); break;
        }
        case 'summary': {
          // `fields` holds [field, note] pairs from one call; all are checked before any is written.
          const pairs: [string, unknown][] = value.fields ?? [[value.field, value.note]];
          const next = {...task.summary};
          for (const [field, note] of pairs) {
            if (!SUMMARY_FIELDS.includes(field)) throw new Error('summary field must be one of: '+SUMMARY_FIELDS.join(', '));
            next[field] = nonempty(note);
          }
          task.summary = next; break;
        }
        case 'usage': {
          // Only platforms with a token source record usage; elsewhere the field stays unmeasured (null).
          const tokens = Number(value.tokens);
          if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('token count required');
          task.tokens=(task.tokens??0)+tokens; break;
        }
        case 'model': {
          // Actual model reported by the platform hook payload; the model never calls this.
          const model = modelName(value.model);
          // A task opened by the prompt hook starts with an unknown model (ADR-0366); the first real one replaces it.
          if (task.model === UNKNOWN_MODEL) { task.model = model; task.models = (task.models ?? []).filter(name => name !== UNKNOWN_MODEL); }
          task.models = [...new Set([...(task.models ?? [task.model]), model])]; break;
        }
        case 'pause': task.status='paused'; task.paused_reason=value.reason ? identifier(String(value.reason)) : 'user'; break;
        // The user's resume grants a new round: the revision's rejection count starts again.
        // After a token-cap pause the cap counts again from the tokens spent so far.
        case 'resume':
          if (task.paused_reason==='task_tokens') task.token_base=task.tokens ?? 0;
          // ADR-0552: the chat that resumes the task takes it over.
          if (value.session) task.session=String(value.session);
          task.status='open'; delete task.paused_reason; task.revision_rejections=0; break;
        case 'cancel': task.status='cancelled'; break;
        case 'replan':
          if (!value.criterion?.length || this.pending(id)) throw new Error('new criteria and resolved external operations required');
          task.criteria=value.criterion.map(nonempty); task.plan_revision++;
          if (value.scope !== undefined) task.scope=scopeEntries(value.scope);
          if (value.brief !== undefined) task.brief=briefText(value.brief);
          task.rejections=(task.rejections??0)+1;task.revision_rejections=0;break;
        case 'checkpoint': task.checkpoint=nonempty(value.note);break;
        case 'close':
          // ADR-0369: no evidence, review, red-first or summary condition; open external operations still hold it.
          if (this.pending(id)) throw new Error('external operations must be resolved');
          task.status='closed';task.closed_at=Date.now();break;
        default: throw new Error('unsupported task action');
      }
      this.save(task);
      this.event(id,action,{status:task.status,plan_revision:task.plan_revision,phase:task.phase,
        ...(value.note ? {note:value.note} : {})});
      return redactDeep(task);
    });
    this.views(id);
    return result;
  }
  handoff(ref: string) {
    const t = this.task(ref);
    const {id,short,platform,project,title,status,criteria,checkpoint,revision,plan_revision}=t;
    return redactDeep({id,short,platform,project,title,status,criteria,checkpoint,revision,plan_revision,
      phase:t.phase,summary:t.summary,pending_external:this.pending(id),
      // ADR-0365: the finding link and the scope travel with the task.
      ...(t.parent ? {parent:t.parent} : {}), scope:t.scope ?? []});
  }
  // Archive file name: sequence + date + title, e.g. `Plan - 03 (2026-11-25).md`; the header carries
  // task id, plan revision and archive reason.
  archive(ref: string, reason?: string) {
    const payload = this.handoff(ref);
    const id = payload.id;
    if (payload.pending_external) throw new Error('external operations unresolved');
    const why = reason === undefined ? (payload.status === 'closed' ? 'kapanış' : 'devir') : nonempty(reason);
    const sequence = transaction(this.db,()=>Number(this.db.prepare(
      "INSERT INTO archives(task,status) VALUES(?,'reserved')").run(id).lastInsertRowid));
    const directory = join(this.directory,'archive');
    const path = join(directory,`Plan - ${String(sequence).padStart(2,'0')} (${new Date().toISOString().slice(0,10)}).md`);
    try {
      mkdirSync(directory,{recursive:true});
      writeFileSync(path,redact([`**İş no:** ${payload.short ?? id} (${id})`,`**Revizyon:** ${payload.plan_revision}`,`**Arşiv nedeni:** ${why}`,'',
        `# ${payload.title}`,'','```json',JSON.stringify(payload,null,2),'```',''].join('\n')),{flag:'wx',flush:true});
      transaction(this.db,()=> {
        this.db.prepare("UPDATE archives SET status='applied' WHERE seq=?").run(sequence);
        this.event(id,'archive',{sequence});
      });
    } catch (error) {
      transaction(this.db,()=>this.db.prepare("UPDATE archives SET status='failed' WHERE seq=?").run(sequence));
      throw error;
    }
    return {sequence,path};
  }
  // Unit: one user task. Accuracy is acceptance without any rejection (a replan);
  // token cost is recorded tokens divided by accepted tasks that have a token source; tasks without
  // one are counted as unmeasured, never estimated. Approval wait is reported apart.
  metrics() {
    const all = this.db.prepare('SELECT data FROM tasks').all().map(row=>JSON.parse(String(row.data)) as Task);
    // Findings are recorded work for later, not user tasks: counted apart.
    const tasks = all.filter(task=>!task.parent);
    const accepted = tasks.filter(task=>task.status==='closed');
    const clean = accepted.filter(task=>!(task.rejections ?? 0));
    const quantile = (values: number[], q: number) => {
      if (!values.length) return null;
      const sorted = [...values].sort((a,b)=>a-b);
      return sorted[Math.min(sorted.length-1, Math.ceil(q*sorted.length)-1)];
    };
    const durations = accepted.filter(task=>task.closed_at && task.started_at).map(task=>task.closed_at!-task.started_at);
    const waits = tasks.filter(task=>task.approved_at && task.started_at).map(task=>task.approved_at!-task.started_at);
    const measured = tasks.filter(task=>typeof task.tokens === 'number');
    const tokens = measured.length ? measured.reduce((sum,task)=>sum+(task.tokens as number),0) : null;
    const acceptedMeasured = accepted.filter(task=>typeof task.tokens === 'number');
    // Shadow gate records (ADR-0365 S7): the measurement a gate needs before it moves to `ihlal`.
    const scope = Object.fromEntries(['scope_change',...SCOPE_GATES].map(kind =>
      [kind, Number((this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE kind=?').get(kind) as any).n)]));
    return {tasks:tasks.length, findings:all.length-tasks.length, accepted:accepted.length, scope, accepted_without_rejection:clean.length,
      acceptance_rate:accepted.length ? clean.length/accepted.length : null,
      rejections:tasks.reduce((sum,task)=>sum+(task.rejections ?? 0),0),
      tokens, tokens_unmeasured:tasks.length-measured.length,
      tokens_per_accepted:acceptedMeasured.length ? acceptedMeasured.reduce((s,t)=>s+(t.tokens as number),0)/acceptedMeasured.length : null,
      duration_ms:{median:quantile(durations,0.5),p95:quantile(durations,0.95)},
      approval_wait_ms:{median:quantile(waits,0.5),p95:quantile(waits,0.95)},
      scope_gates:Object.fromEntries(SCOPE_GATES.map(gate=>{
        const {observed_tasks,flagged_tasks,events,threshold}=this.scopeReview(gate);
        return [gate,{observed_tasks,flagged_tasks,events:events.length,false_rejects:threshold.false_rejects,ready:threshold.ready}];
      })),
      // Budget gate records (ADR-0358): what shadow mode measured before a gate moves to enforce.
      limits:this.limitReport()};
  }
  // False-reject review (ADR-0365 S7): every shadow record of one scope gate in event order, with its
  // task, the call, the targets and the scope it met, plus how many tasks ran under the gate. Whether a
  // record is a false reject is a person's judgement; the gate moves to `ihlal` only by a separate ADR
  // after `min_tasks` observed tasks with none.
  scopeReview(gate: string) {
    if (!SCOPE_GATES.includes(gate)) throw new Error('unknown gate: '+gate+' (choose '+SCOPE_GATES.join(', ')+')');
    const tasks = new Map(this.db.prepare('SELECT data FROM tasks').all()
      .map(row=>JSON.parse(String(row.data)) as Task).map(task=>[task.id,task]));
    const observed = [...tasks.values()].filter(task=>!task.parent && !!task.scope_strict && task.phase==='execution');
    const events = this.db.prepare('SELECT seq,task,data,at FROM events WHERE kind=? ORDER BY seq').all(gate).map(row=>{
      const data=JSON.parse(String(row.data)), task=tasks.get(String(row.task));
      return {seq:Number(row.seq), task:task?.short ?? this.shortOf(String(row.task)), title:task?.title ?? null,
        at:String(row.at), tool:data.tool ?? null, reason:data.reason ?? null,
        targets:data.targets ?? [], command:data.command ?? null, scope:data.scope ?? task?.scope ?? []};
    });
    // The person's verdict per record (`gate-verdict`); the latest one wins.
    const verdicts = new Map<number,string>();
    for (const row of this.db.prepare("SELECT data FROM events WHERE kind='gate_verdict' ORDER BY seq").all()) {
      const data=JSON.parse(String(row.data));
      if (data.gate===gate) verdicts.set(Number(data.seq), String(data.verdict));
    }
    const judged = events.map(event=>({...event, verdict:verdicts.get(event.seq) ?? null}));
    const by_reason: Record<string,number> = {};
    for (const event of events) by_reason[event.reason ?? 'unknown']=(by_reason[event.reason ?? 'unknown'] ?? 0)+1;
    const reviewed = judged.filter(event=>event.verdict).length, false_rejects = judged.filter(event=>event.verdict==='false').length;
    // Ready for `ihlal` (S7): enough tasks ran under the gate, every record was judged and none was a false reject.
    const threshold = {min_tasks:SCOPE_REVIEW_MIN_TASKS, observed_tasks:observed.length, reviewed, unreviewed:judged.length-reviewed,
      false_rejects, ready:observed.length>=SCOPE_REVIEW_MIN_TASKS && reviewed===judged.length && false_rejects===0};
    return {gate, min_tasks:SCOPE_REVIEW_MIN_TASKS, observed_tasks:observed.length,
      flagged_tasks:new Set(events.map(event=>event.task)).size, by_reason, threshold, events:judged};
  }
  // A person's verdict on one shadow record: `ok` (a real breach) or `false` (a false reject).
  gateVerdict(gate: string, seq: number, verdict: string, note?: string) {
    if (!SCOPE_GATES.includes(gate)) throw new Error('unknown gate: '+gate+' (choose '+SCOPE_GATES.join(', ')+')');
    if (!['ok','false'].includes(verdict)) throw new Error('verdict is ok or false');
    const row = this.db.prepare('SELECT task FROM events WHERE kind=? AND seq=?').get(gate, seq);
    if (!row) throw new Error('no '+gate+' record '+seq);
    this.event(String(row.task), 'gate_verdict', {gate, seq, verdict, ...(note ? {note} : {})});
    return {gate, seq, verdict};
  }
  limitReport() {
    const report: Record<string,{shadow:number; enforce:number; max_value:number}> = {};
    for (const row of this.db.prepare("SELECT data FROM events WHERE kind='limit'").all()) {
      const data=JSON.parse(String(row.data));
      const entry=report[data.gate] ??= {shadow:0,enforce:0,max_value:0};
      entry[data.mode==='enforce' ? 'enforce' : 'shadow']++;
      entry.max_value=Math.max(entry.max_value,Number(data.value) || 0);
    }
    return report;
  }
}
