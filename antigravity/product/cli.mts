#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { rootPath, Store, PLATFORMS } from './state.mts';
import { configCommand, findProject, loadProfile, removeSetting, setSetting, setWorkspace } from './policy.mts';
import { chooseContinuation, repairOutput } from './workflow.mts';
import { doctor } from './doctor.mts';
import { health, report } from './health.mts';
import { promptAudit } from './prompt-audit.mts';
import { migrate } from './migrate.mts';
import { mcpCommand } from './mcp.mts';
import { credentialCommand } from './credentials.mts';
import { leanCommand } from './lean.mts';
import { connectorsCommand } from './connectors.mts';
import { workCommand } from './work-state.mts';
import { chatChain } from './hook-state.mts';
import { delegateCommand } from './delegate.mts';
import { decisionCommand } from './memory.mts';
import { claudeDirOf, setup, syncAll, syncInBackground } from './portable.mts';
import { toolsCommand } from './tools.mts';
import { projectToolsCommand } from './project-tools.mts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { knowledgeCommand } from './knowledge.mts';
import { ensureShortcut, moveRoot } from './location.mts';
import { serveSettings } from './settings-ui.mts';
import { turkish } from './config-messages.mts';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { CATALOG_SQL, compareSchemas } from './environments.mts';
import { unsavedCommand } from './session-save.mts';
import { deliver } from './deliver.mts';
import { measure, measurementFile } from './ceiling-measure.mts';
import { usage } from './usage.mts';

// Record commands (attempt, diagnose, claim, renew, transfer) are gone: loops, locks, receipts,
// usage and the actual model are recorded by the platform hooks; diagnosis is `summary --field teshis`.
const commands = ['init', 'doctor', 'measure','settings-path', 'settings-export', 'settings-import', 'settings-set', 'settings-remove', 'settings-location', 'settings-ui', 'workspace', 'profile',
  'start', 'status', 'checkpoint', 'close', 'handoff', 'archive',
  'pause', 'resume', 'cancel', 'replan', 'approve', 'summary', 'continuation', 'metrics', 'migrate', 'finding', 'gate-verdict', 'mcp', 'lean', 'connectors', 'env-check', 'credential', 'decision', 'sync', 'setup', 'work', 'delegate', 'tools', 'knowledge', 'unsaved', 'deliver', 'usage'];

// One syntax line per command: `--help` returns them and a malformed call names its own line, so a
// model never has to guess the form (25.11.2026: 42 of 58 launcher failures were guessed forms).
export const USAGE: Record<string, string> = {
  init: 'init [--apply]', doctor: 'doctor [--project ID] [--repair] | doctor --all | doctor prompt-audit', 'settings-path': 'settings-path',
  'settings-export': 'settings-export [PATH]', 'settings-import': 'settings-import PATH [--apply]',
  'settings-set': 'settings-set PROJECT.FIELD VALUE', 'settings-remove': 'settings-remove PROJECT[.FIELD]', 'settings-location': 'settings-location FOLDER [--apply]',
  'settings-ui': 'settings-ui [--shortcut]', workspace: 'workspace set PROJECT FOLDER', profile: 'profile',
  start: 'start --title TEXT --criterion TEXT [--criterion TEXT ...] [--scope GLOB] [--brief TEXT]',
  status: 'status TASK', checkpoint: 'checkpoint TASK --note TEXT',
  summary: 'summary TASK --field istek|teshis|sonuc|kalan --note TEXT [--field F --note TEXT ...]',
  close: 'close TASK', handoff: 'handoff TASK', archive: 'archive TASK [--note TEXT]',
  pause: 'pause TASK', resume: 'resume TASK', cancel: 'cancel TASK',
  replan: 'replan TASK --criterion TEXT [--criterion TEXT ...] [--scope GLOB] [--brief TEXT] [--quote TEXT]', approve: 'approve TASK --note onay',
  continuation: 'continuation --options JSON --ratio R', metrics: 'metrics [--gate scope_shell|scope_tool]',
  finding: 'finding add TASK --title TEXT --note TEXT',
  'gate-verdict': 'gate-verdict --gate scope_shell|scope_tool --seq N --verdict ok|false [--note TEXT]',
  migrate: 'migrate --from FOLDER --project ID [--apply]',
  mcp: 'mcp status | mcp enable|disable jira|github|postgresql [--platform claude-code|cursor|antigravity] [--apply]',
  lean: 'lean status | lean on|off [--apply]',
  connectors: 'connectors status | connectors suggest | connectors off|on [SERVER] [--apply]',
  'env-check': 'env-check --sql | env-check TASK --work FILE --reference FILE',
  credential: 'credential list --project ID | credential show|set NAME --project ID | credential import --project ID [--apply] | credential run --project ID --connection NAME -- COMMAND [ARGS...]',
  sync: 'sync [--deletions send|restore] [--conflicts local|repository]',
  setup: 'setup [--from URL] [--map FROM=TO ...] [--workspace PROJECT=FOLDER ...]',
  decision: 'decision add TEXT [--pin] [--reason TEXT] [--supersedes K-N[,K-M...]] [--topic FOLDER | --user]',
  knowledge: 'knowledge scan [FOLDER] | knowledge add PATH --type decision|finding|document|script --tags A,B --line TEXT --summary TEXT [--env test|prod|none] [--depends R-N,K-N] [--source PATH ...] [--db NAME --schema FILE] | knowledge fresh [FOLDER] [--schema FILE] | knowledge find TOPIC[,TOPIC] [--folder FOLDER] [--hops N] | knowledge pairs',
  work: 'work show | work add result|open TEXT [--where PATH] | work done N [--topic FOLDER]',
  tools: 'tools [status] | tools on|off NAME... | tools default (aç|kapat|varsayılan) | tools project [PROJECT] | tools allow|disallow SERVER [--project P] | tools sync [--project P]',
  delegate: 'delegate status [gpt|gemini|cursor|claude] [--refresh] | delegate on|off [gpt|gemini|cursor|claude] | delegate order PROVIDER,PROVIDER,...|default | delegate model --level LEVEL --provider PROVIDER --model MODEL|default [--effort EFFORT] | delegate run --level simple|standard|moderate|complex|very-complex|critical --task TEXT [--check COMMAND] [--paths A,B] [--allow PATH] [--review | --no-review] [--provider gpt|gemini|cursor|claude] [--continue | --thread gpt:ID|gemini:ID|cursor:ID|claude:ID] [--read-only] | delegate apply RUN_ID | delegate report [--days N]',
  unsaved: 'unsaved [--json]',
  deliver: 'deliver',
  usage: 'usage [--days N] [--session ID]',
};
export const HELP = {
  usage: 'node cli.mts --platform ID --project ID COMMAND ...; in a package: node launcher.mjs --surface cli task --project PROJECT [--model MODEL] COMMAND ...',
  commands: USAGE,
};

export async function run(argv: string[], root = rootPath()) {
  if (argv.includes('--help') || argv.includes('-h')) return HELP;
  const named = argv.find(arg => Object.hasOwn(USAGE, arg));
  try {
    return await command(argv, root);
  } catch (error) {
    // Argument errors carry the command's own syntax line; state errors pass through unchanged.
    const text = error instanceof Error ? error.message : String(error);
    if (named && /^(Unknown option|Option '|unknown command|excess|summary field|nonempty text|each --field)/.test(text))
      throw new Error(text + '\nusage: ' + USAGE[named]);
    throw error;
  }
}

async function command(argv: string[], root: string) {
  // `credential run ... -- COMMAND ARGS`: everything after `--` is the child's argv, never parsed as options.
  const cut = argv.indexOf('--'), child = cut >= 0 && argv.slice(0, cut).includes('credential') ? argv.slice(cut + 1) : undefined;
  if (child) argv = argv.slice(0, cut);
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, platform: { type: 'string' }, project: { type: 'string' }, connection: { type: 'string' },
    model: { type: 'string' }, surface: { type: 'string', default: 'cli' },
    title: { type: 'string' }, criterion: { type: 'string', multiple: true },
    note: { type: 'string', multiple: true },
    apply: { type: 'boolean' }, revision: { type: 'string' },
    field: { type: 'string', multiple: true },
    options: { type: 'string' }, ratio: { type: 'string' }, scope: { type: 'string', multiple: true },
    repair: { type: 'boolean' }, all: { type: 'boolean' }, from: { type: 'string' }, quote: { type: 'string' }, gate: { type: 'string' },
    seq: { type: 'string' }, verdict: { type: 'string' }, shortcut: { type: 'boolean' },
    sql: { type: 'boolean' }, work: { type: 'string' }, reference: { type: 'string' },
    reason: { type: 'string' }, where: { type: 'string' }, supersedes: { type: 'string' }, topic: { type: 'string' }, user: { type: 'boolean' }, pin: { type: 'boolean' }, brief: { type: 'string' },
    level: { type: 'string' }, task: { type: 'string' }, provider: { type: 'string' }, continue: { type: 'boolean' }, thread: { type: 'string' }, 'read-only': { type: 'boolean' }, refresh: { type: 'boolean' }, effort: { type: 'string' },
    check: { type: 'string' }, paths: { type: 'string' }, allow: { type: 'string', multiple: true }, review: { type: 'boolean' }, 'no-review': { type: 'boolean' }, days: { type: 'string' },
    type: { type: 'string' }, tags: { type: 'string' }, line: { type: 'string' }, summary: { type: 'string' }, env: { type: 'string' },
    depends: { type: 'string' }, source: { type: 'string', multiple: true }, db: { type: 'string' }, schema: { type: 'string' }, folder: { type: 'string' }, hops: { type: 'string' }, session: { type: 'string' },
    json: { type: 'boolean' }, deletions: { type: 'string' }, conflicts: { type: 'string' }, map: { type: 'string', multiple: true }, workspace: { type: 'string', multiple: true },
  } });
  const [command, subject, stage, ...extra] = positionals;
  if (values.help) return HELP;
  if (!commands.includes(command) || (command !== 'tools' && extra.length > (command === 'work' || command === 'workspace' ? 1 : 0)) || (stage !== undefined && !['settings-set','workspace','finding','mcp','credential','decision','connectors','work','delegate','tools','knowledge'].includes(command)))
    throw new Error('unknown command or excess arguments');
  if (command === 'continuation') {
    // Continue, compact or hand off: measured options in, one choice out. Malformed adapter JSON
    // gets one deterministic repair (the outermost array), never a second attempt.
    const options = await repairOutput(values.options ?? '', value => {
      if (!Array.isArray(value)) throw new Error('options must be a JSON array');
      return value;
    }, async raw => raw.slice(raw.indexOf('['), raw.lastIndexOf(']') + 1));
    const ratio = Number(values.ratio);
    if (!Number.isFinite(ratio) || ratio < 0) throw new Error('capacity ratio required');
    return {choice: chooseContinuation(options, ratio)};
  }
  if (command === 'doctor') {
    if (subject === 'prompt-audit') return promptAudit(root, {cwd: process.cwd()});
    if (subject !== undefined) throw new Error('unknown command or excess arguments');
    // --all: setup checks, every push test suite and database reachability as one list of geçti/uyarı/geçmedi lines.
    if (values.all) { const r = await health(root, {cwd: process.cwd()}); return {report: report(r.items), ok: r.ok}; }
    return doctor(root, {project: values.project, cwd: process.cwd(), repair: values.repair ? true : 'auto'});
  }
  if (command === 'settings-location') {
    // Moves the data root; dry run unless --apply. The old folder is kept.
    if (!subject) throw new Error('settings-location FOLDER required');
    return moveRoot(subject, !!values.apply);
  }
  if (command === 'settings-ui') {
    // The settings page runs until the page is closed; --shortcut (re)creates the desktop shortcut.
    if (subject) throw new Error('excess arguments');
    if (values.shortcut) return ensureShortcut(root, {force: true});
    const running = await serveSettings();
    console.log(JSON.stringify({url: running.url, note: 'Sayfayı kapatınca servis durur.'}));
    await running.closed;
    return {closed: true};
  }
  if (command === 'workspace') {
    // This machine's folder of a project (device.yaml), validated and written atomically.
    if (subject !== 'set' || !stage || extra.length !== 1) throw new Error('unknown command or excess arguments');
    return setWorkspace(root, stage, extra[0]);
  }
  if (command === 'settings-set') {
    if (!subject || stage === undefined) throw new Error('settings-set PROJECT.FIELD VALUE required');
    return setSetting(root, subject, stage);
  }
  if (command === 'settings-remove') {
    if (!subject) throw new Error('settings-remove PROJECT[.FIELD] required');
    return removeSetting(root, subject);
  }
  if (command === 'init' || command.startsWith('settings-'))
    return configCommand(root, command, subject, !!values.apply);
  if (command === 'migrate') {
    // Plugin credential folder -> device.yaml references; names only, dry run unless --apply.
    if (!values.from || !values.project || subject) throw new Error('migrate needs --from FOLDER and --project ID');
    return migrate(root, {from: values.from, project: values.project, apply: !!values.apply});
  }
  if (command === 'credential') {
    // Names in the list; a value is shown or typed only on the person's own terminal (ADR-0439).
    return credentialCommand(root, subject, stage, values.project, {apply: !!values.apply, connection: values.connection, argv: child});
  }
  if (command === 'decision') {
    // Decision ledger (ADR-0448): a free-text decision, or one that replaces an earlier entry.
    const added = decisionCommand(root, process.cwd(), subject, stage, {reason: values.reason, supersedes: values.supersedes, topic: values.topic, user: values.user, pin: values.pin});
    syncInBackground(root);
    return added;
  }
  if (command === 'measure') {
    // ADR-0513: this device's handoff-ceiling measurement now, beside every device's last one from the sync repository.
    if (subject !== 'ceiling' || stage) throw new Error('measure needs ceiling');
    const folder = join(measurementFile(root, claudeDirOf()), '..');
    const devices = existsSync(folder) ? readdirSync(folder).filter(name => name.endsWith('.json'))
      .map(name => { const r = JSON.parse(readFileSync(join(folder, name), 'utf8')); return {device: r.device, at: r.at, sessions: r.sessions, successors: r.successors, minimax: r.minimax, regret: r.regret}; }) : [];
    return {here: measure(claudeDirOf()), devices};
  }
  if (command === 'usage') {
    // Tokens and estimated dollars from Claude Code transcripts (`/teshis-maliyet`); with --session, its diagnosis.
    const days = Number(values.days ?? 7);
    if (subject || !(days > 0)) throw new Error('unknown command or excess arguments');
    return usage(claudeDirOf(), {days, session: values.session});
  }
  if (command === 'sync' || command === 'setup') {
    // Moving between machines (ADR-0503): ledgers, Claude settings and policy through the sync repository.
    if (subject) throw new Error('unknown command or excess arguments');
    if (command === 'sync') {
      // ADR-0596: the answer to a refused mass deletion.
      const deletions = values.deletions;
      if (deletions !== undefined && deletions !== 'send' && deletions !== 'restore') throw new Error('--deletions send ya da restore bekler: ' + deletions);
      // ADR-0604: the answer to a conflict.
      const conflicts = values.conflicts;
      if (conflicts !== undefined && conflicts !== 'local' && conflicts !== 'repository') throw new Error('--conflicts local ya da repository bekler: ' + conflicts);
      return syncAll(root, claudeDirOf(), Date.now(), deletions, conflicts);
    }
    // Without --from: the repository of the GitHub sign-in (ADR-0504).
    return setup(root, claudeDirOf(), values.from, values.map ?? [], Date.now(), {workspaces: values.workspace ?? []});
  }
  if (command === 'mcp') {
    // On-demand MCP server in this workspace's MCP file (ADR-0372); dry run unless --apply.
    if (!subject) throw new Error('mcp needs status, enable or disable');
    return mcpCommand(process.cwd(), {action: subject, service: stage, platform: values.platform, apply: !!values.apply});
  }
  if (command === 'lean') {
    // Per-project token saving (docs/token-deneyleri.md); dry run unless --apply.
    if (!subject) throw new Error('lean needs status, on or off');
    return leanCommand(process.cwd(), {action: subject, apply: !!values.apply});
  }
  if (command === 'connectors') {
    // Connector profile (ADR-0473): MCP servers the workspace's work never calls are denied; dry run unless --apply.
    if (!subject) throw new Error('connectors needs status, suggest, off or on');
    return connectorsCommand(process.cwd(), {action: subject, server: stage, apply: !!values.apply});
  }
  if (command === 'knowledge') {
    // Knowledge records (ADR-0484): an index of earlier findings with a deterministic freshness check.
    return knowledgeCommand(root, process.cwd(), subject, stage, {type: values.type, tags: values.tags, line: values.line, summary: values.summary,
      env: values.env, depends: values.depends, sources: values.source, db: values.db, schema: values.schema, folder: values.folder, hops: values.hops});
  }
  if (command === 'work') {
    // Work state document (ADR-0473): the work's open items and results, kept in one file.
    return workCommand(root, process.cwd(), subject, {kind: subject === 'add' ? stage : undefined,
      text: subject === 'done' ? stage : extra[0] ?? undefined, where: values.where, topic: values.topic}, undefined, chatChain(root, process.env.CLAUDE_CODE_SESSION_ID));
  }
  if (command === 'tools') {
    // Blocked tools (ADR-0481): tool groups left out of every session's prompt, by the user settings' deny list.
    // Project tools (ADR-0524): the MCP servers each project's chats may load.
    if (['project', 'allow', 'disallow', 'sync'].includes(subject ?? ''))
      return projectToolsCommand(root, process.cwd(), subject, {server: stage, project: values.project});
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return toolsCommand(root, claudeDir, subject, [stage, ...extra].filter((name): name is string => !!name));
  }
  if (command === 'delegate') {
    // External subagents (ADR-0474, ADR-0532): GPT, Gemini, Cursor and Claude Code CLIs in the user's order while their quota lasts, then Claude.
    return delegateCommand(root, process.cwd(), subject, stage, {level: values.level, task: values.task, provider: values.provider,
      continue: !!values.continue, thread: values.thread, readOnly: !!values['read-only'], refresh: !!values.refresh,
      check: values.check, paths: values.paths?.split(',').map(p => p.trim()).filter(Boolean), allow: values.allow,
      review: values['no-review'] ? false : values.review ? true : undefined, days: values.days ? Number(values.days) : undefined,
      model: values.model, effort: values.effort});
  }
  if (command === 'unsaved') {
    // Unsaved work across all work trees known to the write-locks DB (ADR-0487).
    if (subject) throw new Error('excess arguments');
    return unsavedCommand(root, {json: !!values.json});
  }
  if (command === 'deliver') {
    // The one push of the work waiting on the project's delivery branch (ADR-0592).
    if (subject) throw new Error('excess arguments');
    return deliver(root, process.cwd());
  }
  // Environment contract (ADR-0396): the catalog query both databases answer read-only.
  if (command === 'env-check' && values.sql) {
    if (subject) throw new Error('excess arguments');
    return {sql: CATALOG_SQL};
  }
  const {model, surface, title, criterion} = values;
  // ADR-0467: a task command run from the agent's shell (the `orkestra` user command) names neither: the
  // project is the workspace's, as the hooks resolve it; Claude Code marks its shell with CLAUDECODE=1.
  const project = values.project ?? findProject(root, process.cwd())?.project;
  const platform = values.platform ?? (process.env.CLAUDECODE === '1' ? 'claude-code' : undefined);
  if (!platform || !project || !Object.hasOwn(PLATFORMS, platform)) throw new Error('explicit platform and project required');
  if (!['cli', 'ide'].includes(surface)) throw new Error('invalid surface');
  if (command === 'profile') return loadProfile(root, project);
  const store = new Store(root, platform, project);
  try {
    if (command === 'start') return store.start({ title, criteria: criterion, model, surface,
      profile: loadProfile(root, project), scope: values.scope, brief: values.brief, session: process.env.CLAUDE_CODE_SESSION_ID });
    if (command === 'metrics') return values.gate === undefined ? store.metrics() : store.scopeReview(values.gate);
    // A person's verdict on a shadow record (ADR-0365 S7); the agent's shell is refused this command.
    if (command === 'gate-verdict') return store.gateVerdict(values.gate ?? '', Number(values.seq), values.verdict ?? '', values.note?.at(-1));
    if (command === 'finding') {
      if (subject !== 'add' || !stage) throw new Error('unknown command or excess arguments');
      if ((values.note ?? []).length > 1) throw new Error('excess arguments: one --note');
      return store.finding(stage, {title, note: values.note?.[0]});
    }
    if (!subject) throw new Error('task identifier required');
    if (command === 'status') return store.status(subject);
    if (command === 'env-check') {
      // Work against reference schema snapshots (ADR-0396); shadow: the result is recorded, nothing is refused.
      if (!values.work || !values.reference) throw new Error('env-check needs --work FILE and --reference FILE');
      const roles = loadProfile(root, project).policy.environments ?? {};
      const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
      const result = compareSchemas(read(values.work), read(values.reference), {work: roles.work?.schema, reference: roles.reference?.schema});
      store.event(store.resolve(subject), 'env_check', {drift: result.drift, compared: result.compared,
        missing: result.missing.length, extra: result.extra.length, changed: result.changed.length});
      return result;
    }
    if (command === 'handoff') return store.handoff(subject);
    if (command === 'archive') return store.archive(subject, values.note?.at(-1));
    const fields = values.field ?? [], notes = values.note ?? [];
    if (command === 'summary') {
      // Several fields in one call (I-275, ADR-0361): pairs in order, written together or not at all.
      if (!fields.length || fields.length !== notes.length) throw new Error('each --field needs one --note');
      return store.update(subject, 'summary', {fields: fields.map((field, index) => [field, notes[index]])});
    }
    if (notes.length > 1) throw new Error('excess arguments: one --note');
    const details: Record<string, unknown> = { ...values, field: fields[0], note: notes[0], stage, session: process.env.CLAUDE_CODE_SESSION_ID };
    return store.update(subject, command, details);
  } finally {
    store.close();
  }
}

// Record commands print a brief task: each output enters the model's context and is re-read on every
// later turn (live3c: ~1.5k characters per call). `status` keeps the full view.
const BRIEF = new Set(['start', 'summary']);
export function brief(task: any) {
  return {id: task.id, short: task.short, status: task.status, phase: task.phase};
}

try {
  const argv = process.argv.slice(2);
  const result: any = await run(argv);
  if (typeof result?.exit === 'number') process.exitCode = result.exit;
  else if (typeof result?.report === 'string') { console.log(result.report); if (!result.ok) process.exitCode = 1; }
  else {
  const named = argv.find(arg => BRIEF.has(arg));
  console.log(JSON.stringify(named && result && Array.isArray(result.criteria) && result.summary ? brief(result) : result));
  if (result && 'blocked' in result && result.blocked) process.exitCode = 2;
  }
} catch (error) {
  // Settings commands are run by people: their configuration errors are worded in Turkish.
  const message = error instanceof Error ? error.message : 'command failed';
  const person = process.argv.slice(2).some(arg => /^(?:init|doctor|workspace|settings-\w+)$/.test(arg));
  console.error(person ? turkish(message) : message);
  process.exitCode = 2;
}
