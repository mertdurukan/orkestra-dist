#!/usr/bin/env node
// Platform hook entry: `node hooks.mts PLATFORM EVENT` reads the platform's hook JSON on stdin.
// Blocking gates (force push guard, configuration guard, settings request, stage and question write
// lock, scope, working-tree write lock, loop guard, paused task, loop budget, external operation permission)
// and the task record (checkpoint, token usage, actual model, handoff) run here, so
// the model never calls a record command. A passing gate adds no text to the model's context.
// Every refusal is `deny` with a reason on all three platforms; approval comes from the user's own
// words in that turn, never from a platform `ask` dialog (not enforced by every platform).
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, extname, isAbsolute, join, relative, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {homedir, tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {LOCATION_FILE, PLATFORMS, Store, digest, homeRoot, limitMode, present, redact, rootPath,
  writeText} from './state.mts';
import {findProject, loadProfile} from './policy.mts';
import {handoffDirectory, handoffDocument, handoffPoint, noteBase, noteCompactions, readRecord, sessionKey,
  successorKey} from './handoff.mts';
import {openSuccessor} from './successor.mts';
import {sweepInBackground} from './branch-archive.mts';
import {deliverToMain, saveTrees, takeDeliveryFailures} from './session-save.mts';
import {SENDEN} from './awaited.mts';
import {agentInputRefusal} from './agent-inputs.mts';
import {rtkBreaks, unsafeDelete} from './delete-guard.mts';
import {MAX_BYTES, agentResult, documentLines, largeDocuments, largeReadRules, wholeRead} from './large-reads.mts';
import {knownSummary, noteDocument, workFolder} from './work-state.mts';
import {enforcement, findIndex, missingRecord, noteKnowledgeRead, recordFor, settlePending} from './knowledge.mts';
import {checkout, decisionBlock, disableAutoMemory, importClaudeMemory, projectMemory, recallDecisions,
  recordDecision} from './memory.mts';
import {message} from './messages.mts';
import {viewableCopy, viewableMentions} from './viewable.mts';
import {describeEnvironments, needsEnvironments} from './environments.mts';
import {projectRules} from './config-sync.mts';
import {syncInBackground} from './portable.mts';
import {liveInBackground} from './live.mts';
import {MIN_STEMS, TOUCH_MS, repositoryFile, repositoryOf, stems, topicConfig, topicKeys,
  withTopics} from './topics.mts';
import {windowFor} from './models.mts';
import {modelRefusal, quietClaude, syncClaudeSettings} from './model-guard.mts';
import {syncBlockedTools} from './tools.mts';
import {inheritTrust, mcpRefusal, syncProject} from './project-tools.mts';
import {delegateNote, log as logDelegate, quotaView, refreshIfStale} from './delegate.mts';
import {LONG_MS, commandKey, predicted, recordDuration} from './background.mts';
import {isMain, realPath} from './fsutil.mts';
import {type Outcome, PHASES, render} from './hook-platform.mts';
import {type Bag, type HookEvent, antigravityExit, antigravityUsage, clip, cursorContext, normalize, pick,
  transcriptUsage} from './hook-event.mts';
import {automated} from './prompt-words.mts';
import {type HookState, MAX_FAILURES, MAX_TREES, type Options, chatTitle, readState, stateFile, turn} from './hook-state.mts';
import {type Word, bindings, dialect, drivePath, expand, invoked, literals, shellReads, shellTargets, within,
  withoutBodies} from './shell-lines.mts';
import {aiTrace, externalAction, forcePush, git, pushPlaces, pushRefusal, realPlace} from './git-rules.mts';
import {LOCK_INFLIGHT_MS, LOCK_TTL_MS, changedTrees, lockTargets, releaseLock, renewLocks, workTree,
  writeLock} from './write-locks.mts';
import {inScope, scopeViolation, scratch, shellCode} from './write-scope.mts';
import {GRACE, MANUAL, RESUME, headless, lastContext, notePoint, promptHandoff, pushAllowedFor, recordDirectories,
  rereadOf, stopHandoff, successorCall, windUp, worked} from './hook-handoff.mts';
export {findProject};
export {render, type Phase, type Outcome};

// ADR-0472: Claude Code gives the model a hook's additionalContext over 10,000 characters only as a file path and
// a 2 KB preview (measured 04.12.2026: 9,900 characters reached the model, 10,100 did not). 64 of 77 successors
// then read that file and the handoff document both: a median 33k characters for one document.
export const HOOK_CONTEXT_CHARS = 9500;

// ---- gates ---------------------------------------------------------------------------------
// Scope change (P8): `cli.mts replan` needs `--quote` with at least three words copied verbatim from
// this turn's user prompt. Shadow by default (event only); ORKESTRA_GATE_SCOPE_CHANGE=ihlal denies.
export function scopeBreach(event: HookEvent, prompt: string | null) {
  if (event.tool !== 'shell' || !event.command || !/\bcli\.mts\b/.test(event.command) || !/\breplan\b/.test(event.command)) return false;
  const match = /--quote(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(event.command);
  const quote = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return quote.split(/\s+/).filter(Boolean).length < 3 || !prompt?.includes(quote);
}
// A settings or verdict command counts only when the line runs the orkestra CLI with it, as in
// `forcePush`: `node … cli.mts settings-set`, `node … launcher.mjs --surface cli settings-ui`,
// `orkestra mcp enable`. A grep pattern, a file name (`settings-ui.mts`) or a commit message that
// mentions one is data (27.11.2026). The command word must follow the CLI's name or a dynamic word
// (`node $CLI settings-set`); a dynamic program name and inline code are read as text (the safe side).
const SETTINGS_WORD = /^settings-(?:set|remove|import|location|ui)$/i;
const SETTINGS_TEXT = /\bsettings-(?:set|remove|import|location|ui)\b(?![.\w-])|\bmcp\W{1,4}(?:enable|disable)\b|\bworkspace\W{1,4}set\b/i;
// A verdict on a shadow gate record is a person's judgement (ADR-0365 S7).
const VERDICT_WORD = /^gate-verdict$/i;
const VERDICT_TEXT = /\bgate-verdict\b(?![.\w-])/i;
// `orkestra` is the product's bin (ADR-0382).
const CLI_NAME = /^(?:cli\.mts|launcher\.mjs|orkestra(?:\.(?:cmd|ps1|exe|mjs))?)$/i;
// Interpreter code that starts no process, loads no module at run time and evaluates no text cannot run the
// CLI: `credential show` or `settings-set` in its string literals is data it writes (`python - <<'EOF'`
// editing cli.mts was refused twice as a credential read, ADR-0461). Triple-quoted strings are cut first,
// so a quote inside one cannot end it early.
// A name built from strings reaches a runner too (`getattr(os, 'sys'+'tem')`, `process.getBuiltinModule(...)`,
// `(()=>{}).constructor`), so reflection, module tables and any Python import outside SAFE_MODULES count;
// so does a pipe open (`open(F, "|cmd")`); Python's `open` starts nothing.
const RUNNER = /\b(?:subprocess|child_process|execa|pty|commands|system|popen|\w*spawn\w*|\w*exec\w*|eval|compile|Function|require|__import__|importlib|runpy|Deno|Bun|shell_exec|passthru|proc_open|pcntl_\w+|qx|Process|Start-Process|Invoke-Expression|iex|Invoke-Command|startfile|getattr|setattr|__builtins__|builtins|globals|locals|vars|__dict__|__class__|__subclasses__|breakpoint|modules|constructor|globalThis|module|Reflect|Kernel|send|public_send|Open3|ctypes)\b|\bglobal\s*[.[]|\bprocess\s*(?:\[|\.\s*(?!(?:argv|env|stdout|stderr|exit|exitCode|cwd|platform)\b)\w)|%x|\bimport\s*\(|\bimport\b[^\n;]*\bfrom\s*\x01|^\s*import\s*\x01|[`$]/m;
const SAFE_MODULES = /^(?:re|json|sys|pathlib|textwrap|difflib|collections|itertools|functools|datetime|time|math|string|glob|fnmatch|codecs|io|unicodedata|hashlib|base64|typing|dataclasses|enum|statistics|random|copy|pprint|csv)$/;
const inert = (code: string, python: boolean) => {
  const text = literals(code.replace(/("""|''')[\s\S]*?\1/g, "''"), false).text;
  if (RUNNER.test(text) || !python && /\bopen\b/.test(code) && /["']\s*\||\|\s*["']/.test(code)) return false;
  for (const match of text.matchAll(/(?:^|[;\n])\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/g))
    if ((match[1] ?? match[2]).split(',').some(name => !SAFE_MODULES.test(name.trim().split('.')[0]))) return false;
  return true;
};
// The CLI itself changes nothing here: `--help` anywhere prints the usage, `settings-set` alone is refused.
const changesNothing = (words: Word[], at: number) => words.some(item => !item.dynamic && /^(?:--help|-h)$/.test(item.text))
  || at === words.length - 1 && /^settings-(?:set|remove)$/i.test(words[at].text);
// `orkestra …` or `node cli.mts …`; behind any other program (`xargs orkestra settings-set`) arguments may follow.
const ownCli = (words: Word[]) => {
  const cli = words[0].text === 'node' ? 1 : 0;
  return !!words[cli] && !words[cli].dynamic && CLI_NAME.test(words[cli].text.replace(/^.*[\\/]/, ''));
};
function cliCommand(command: string, word: RegExp, text: RegExp, mcp = false) {
  const {runs, code, programs, foreign} = invoked(command);
  return runs.some(words => {
    if (words[0]?.dynamic) return text.test(words.map(w => w.text).join(' '));
    const at = words.findIndex((item, index) => !item.dynamic && (word.test(item.text)
      || mcp && /^mcp$/i.test(item.text) && /^(?:enable|disable)$/i.test(words[index + 1]?.text ?? '')
      || mcp && /^workspace$/i.test(item.text) && /^set$/i.test(words[index + 1]?.text ?? '')));
    if (at > 0 && ownCli(words) && changesNothing(words, at)) return false;
    return at > 0 && words.slice(0, at).some(item => item.dynamic || CLI_NAME.test(item.text.replace(/^.*[\\/]/, '')));
  }) || code.some(item => text.test(item) && !(programs.includes(item) && inert(item, !foreign.includes(item))));
}
// A run of the CLI whose subcommand is a variable may be any command (`orkestra $x`); with `family`, also one
// whose action after that subcommand is (`orkestra credential $y`). Both passed every gate (ADR-0461).
function opaqueCli(command: string, family?: RegExp) {
  return invoked(command).runs.some(words => {
    const cli = words.findIndex(item => !item.dynamic && CLI_NAME.test(item.text.replace(/^.*[\\/]/, '')));
    if (cli < 0 || words.slice(0, cli).some((item, index) => item.dynamic
      || (index ? !item.text.startsWith('-') : !/^(?:node|bun|deno)$/.test(item.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''))))) return false;
    const sub: Word[] = [];
    for (let index = cli + 1; index < words.length; index++) {
      if (!words[index].dynamic && /^--(?:project|platform|surface|root)$/.test(words[index].text)) index++;
      else if (words[index].dynamic || !words[index].text.startsWith('-')) sub.push(words[index]);
    }
    return !!sub[0]?.dynamic || !!family && family.test(sub[0]?.text ?? '') && !!sub[1]?.dynamic;
  });
}
export const settingsCommand = (command: string) => cliCommand(command, SETTINGS_WORD, SETTINGS_TEXT, true) || opaqueCli(command);
export const verdictCommand = (command: string) => cliCommand(command, VERDICT_WORD, VERDICT_TEXT);
export const approveCommand = (command: string) => cliCommand(command, /^approve$/i, /\b(?:cli\.mts|launcher\.mjs|orkestra)\b[\s\S]*\bapprove\b/i);
// Credential values stay out of the model's context (ADR-0439): `credential show`, the plain-text credential
// folder and a direct Credential Manager read are refused; the agent uses a credential by its connection name.
const CREDENTIAL_SHOW = /\bcredential\W{1,4}show\b/i;
const CREDENTIAL_STORE = /\.orkestra[\\/]+credentials(?![\w.-])|\bGet-StoredCredential\b/i;
// A Credential Manager read is code that loads the API (`grep CredReadW policy.mts` is data).
const CREDENTIAL_API = (command: string) => /\bCredRead[AW]?\b/i.test(command) && /\b(?:Add-Type|DllImport|ctypes|windll|ffi)\b/i.test(command);
// File names are no values: a line whose every mention of the store is a listing and whose other commands
// only print or count passes (ADR-0456; `ls`, `Get-ChildItem`, `Test-Path` refused 5 times, 01–02.12.2026).
// A heredoc body or inline code on the line, a reader of the listed names (`| Get-Content`, `| xargs cat`,
// `do cat "$f"`) and a dynamic program keep it refused.
const NAMES = /^(?:ls|dir|get-childitem|gci|test-path)$/;
const PRINTS = /^(?:echo|printf|write-output|write-host|orkestra|head|tail|sort|uniq|wc|measure-object|select-object|sort-object|format-table|format-list|out-string|for|done)$/;
// A statement that never names the store reads none of it when no statement naming it hands anything on:
// no loop, assignment, redirection or tee (`gci store | select Name; Select-String -Path db.py` was refused,
// ADR-0461). A file the listing writes and a later call reads stays possible, as across two calls.
const HANDS_ON = /(?:^|[\s;(])\$?[A-Za-z_][\w:]*\s*\+?=(?!=)|[<>]|\b(?:tee|tee-object|out-file|set-variable|set-content|add-content|export-\w+)\b|-(?:OutVariable|ov|PipelineVariable|pv)\b/i;
const LOOPS = /(?:^|[\s;&|(])(?:for|foreach|while|until|do|done|select|function|xargs)(?=[\s;(]|$)/i;
const DISCARD = /\d?>(?:&\d|\s*(?:\/dev\/null|\$null|nul)\b)/gi;
// A ForEach-Object block that only reshapes the item's name (`{ $_.FullName.Replace($root, '') }`) prints a name.
const NAME_BLOCK = /(?:\bForEach-Object|%)\s*\{\s*\$_\.(?:Name|FullName|BaseName|Extension|PSChildName)(?:\.(?:Replace|Substring|TrimStart|TrimEnd|Trim|ToLower|ToUpper)\([^()]*\))*\s*\}/gi;
// Statements: split at `;`, `&&`, `||`, `&` and line breaks outside quotes and brackets.
function statements(text: string) {
  const parts: string[] = [];
  let quote = '', depth = 0, start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) { if (char === quote) quote = ''; else if (char === '`' || char === '\\' && quote === '"') index++; continue; }
    if (char === "'" || char === '"') quote = char;
    else if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
    else if (!depth && (char === ';' || char === '\n' || char === '|' && text[index + 1] === '|'
      || char === '&' && text[index - 1] !== '>' && text[index + 1] !== '>')) {
      parts.push(text.slice(start, index));
      if (text[index + 1] === char) index++;
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}
function namesOnly(command: string) {
  const bodies: string[] = [], text = withoutBodies(command, bodies).replace(NAME_BLOCK, 'Select-Object');
  if (bodies.some(body => CREDENTIAL_STORE.test(body))) return false;
  const naming = statements(text).filter(part => CREDENTIAL_STORE.test(part));
  // The store named only in text the reading dropped (a PowerShell here-string `@'...'@` piped into python).
  if (!naming.length) return false;
  if (LOOPS.test(text) || naming.some(part => HANDS_ON.test(part.replace(DISCARD, '')))) return listing(command.replace(NAME_BLOCK, 'Select-Object'));
  return naming.every(listing);
}
function listing(command: string) {
  const {runs, code} = invoked(command);
  if (code.length) return false;
  return runs.every(words => {
    const program = words[0].dynamic ? '' : words[0].text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (NAMES.test(program)) return true;
    // A substitution's text is checked as its own run.
    const text = words.map(w => w.text).join(' ').replace(/\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`/g, '');
    if (CREDENTIAL_STORE.test(text) || !PRINTS.test(program) && !/^\.\w+$/.test(program)) return false;
    if (program === 'orkestra') return words.slice(1, 3).every(w => !w.dynamic) && (words[1]?.text !== 'credential' || words[2]?.text === 'list');
    // `head` with a file argument reads that file; only stdin (the listing) is safe.
    return !/^(?:head|tail|sort|uniq|wc)$/.test(program) || words.slice(1).every(w => !w.dynamic && /^(?:-|\d+$)/.test(w.text));
  });
}
export function credentialRead(event: HookEvent) {
  if (event.tool === 'shell' && event.command)
    return CREDENTIAL_STORE.test(event.command) && !namesOnly(event.command) || CREDENTIAL_API(event.command)
      || CREDENTIAL_SHOW.test(event.command) && cliCommand(event.command, /^credential$/i, CREDENTIAL_SHOW)
      || opaqueCli(event.command, /^credential$/i);
  const folder = join(homedir(), '.orkestra', 'credentials');
  const path = pick(event.args, ['file_path', 'notebook_path', 'path', 'Path', 'target_file', 'TargetFile', 'AbsolutePath']);
  return typeof path === 'string' && (CREDENTIAL_STORE.test(path) || within(folder, resolve(event.cwd, path)));
}
const CONFIG_FILE = /\b(?:orchestrator|device)\.yaml\b|(?:\.orkestra|LOCALAPPDATA%?[\\/]Orkestra|Local[\\/]Orkestra)[\\/](?:config|state|location\.json)(?![\w.-])/i;
// Not a bare `orkestra/state`: the repository itself is named orkestra and holds `state.mts`.
// Configuration, task state and the pointer to a chosen data root (`location.json` in the home root):
// an agent that could rewrite the pointer could swap in a configuration of its own.
function guarded(root: string) {
  const paths = [join(root, 'config'), join(root, 'state')];
  try { paths.push(join(homeRoot(), LOCATION_FILE)); } catch { /* no home folder: no pointer */ }
  return paths;
}
// An external subagent's worktree (ADR-0496) lies under the state folder but is a copy of the user's work,
// not task state: Orkestra's own hooks run inside a Cursor subagent and refused every write there (live
// 11.12.2026). Its patch still passes the delegate gate before it lands.
const delegateWork = (root: string, target: string) => within(join(root, 'state', 'delegate', 'work'), target);
// The user's own records (ADR-0575): decision ledgers, handoffs and templates, with their copies in the sync
// repository. No command deletes one, so the guard asks for consent instead of refusing.
const RECORDS = [['state', 'memory'], ['state', 'handoffs'], ['config', 'memory'], ['config', 'handoffs'], ['config', 'sablonlar']];
const RECORD_PATH = /[\\/](?:state[\\/](?:memory|(?:[\w-]+[\\/][\w-]+[\\/])?handoffs)|config[\\/](?:memory|handoffs|sablonlar))(?![\w.-])/gi;
const isRecord = (root: string, target: string) => RECORDS.some(path => within(join(root, ...path), target))
  // A registered project keeps its handoffs under `state/PLATFORM/PROJECT/handoffs` (travel.mts `handoffDirectories`).
  || /^[\w-]+[\\/][\w-]+[\\/]handoffs(?:[\\/]|$)/.test(relative(resolve(root, 'state'), resolve(target)));
const SHELL_WRITE = /(?:^|[^<>=!-])>{1,2}(?!=)|\b(?:set-content|add-content|out-file|new-item|copy-item|move-item|remove-item|rename-item|tee|sed\s+-i|cp|mv|copy|move|del|rm|echo)\b/i;
// A shell write into the configuration or task state: a placed target there, or a write that cannot be
// placed on a line that names those files. Reading them (`cat orchestrator.yaml; echo ---`) is no write;
// the whole-line test (a writer word anywhere plus the file name anywhere) refused it (27.11.2026).
// A target named by a variable is read through the line's own literal assignments (`W=/x`, `$f="$s\a"`,
// `p='a.md'`); only a target that still cannot be placed falls back to the line naming those files
// (`W=/x; rm $W/a; grep x device.yaml` was refused, 27.11.2026).
// The fallback reads what the line runs: its commands and code, not a quoted heredoc body it writes out
// (`cat > "$TEMP/x.mts" <<'EOF'` naming `.orkestra/config` was refused, ADR-0456). A copy of the files
// under a scratch folder is no configuration.
// 'record': the line writes guarded files and all of them are the user's records.
function configWrite(command: string, cwd: string, root: string | undefined): 'config' | 'record' | false {
  if (!root) return CONFIG_FILE.test(command) && SHELL_WRITE.test(command) && 'config';
  const candidate = shellTargets(command, cwd);
  if (!candidate) return false;
  const paths = guarded(root);
  const hits = (target: string) => paths.some(path => within(path, target)) && !delegateWork(root, target)
    || /^(?:orchestrator|device)\.yaml$/i.test(basename(target)) && !scratch(target);
  let record = false;
  const config = (target: string) => !(isRecord(root, target) && (record = true));
  if (candidate.targets.some(target => hits(target) && config(target))) return 'config';
  const {runs, code} = invoked(command);
  const line = [withoutBodies(command), ...code, ...runs.map(words => words.map(w => w.text).join(' '))].join('\n');
  const named = CONFIG_FILE.test(line.includes('..') ? line : line.replace(RECORD_PATH, ''));
  // `%LOCALAPPDATA%` (cmd) is a literal to the reader, so its target lands in the wrong folder.
  if (named && candidate.targets.some(target => /%\w+%/.test(target))) return 'config';
  const values = bindings(command);
  const open = candidate.open.some(({text, directory}) => {
    // A bare name the line never assigns is a code variable (`def w(p): open(p, 'w')`), no file named `p`.
    if (text !== null && /^[A-Za-z_]\w*$/.test(text) && !values.has(text.toLowerCase())) return named;
    let path = text === null ? null : expand(text, values);
    if (path === null) return named;
    path = drivePath(path.replace(/^~(?=[\\/]|$)/, () => homedir()));
    if (!isAbsolute(path) && directory === null) return CONFIG_FILE.test(path) || named;
    const target = resolve(directory ?? cwd, path);
    return (hits(target) || CONFIG_FILE.test(path) && !scratch(target) && !delegateWork(root, target)) && config(target);
  });
  return open ? 'config' : record && 'record';
}
const writes = (event: HookEvent) => event.tool === 'write' || event.tool === 'delete'
  || (event.tool === 'shell' && /\bgit\s+commit\b/i.test(event.command ?? ''));
const isReadTool = (name: string) => name === 'Read' || name === 'read_file';
const isAgentTool = (name: string) => name === 'Agent' || name === 'Task' || name === 'invoke_subagent';
// ADR-0486: a call goes to Claude only when no provider has quota left, or with a `Needs Claude:` line that names
// what only this chat has (MCP tools, connectors), recorded; any other call is sent back, every time.
const NEEDS_CLAUDE = /^\s*Needs Claude:\s*(.{20,}?)\s*$/im;
// ADR-0556: the router, not the model, sends the piece out: the call becomes a Haiku runner of `delegate run`,
// and the model gets the external result as its subagent's answer. The level follows the model it asked for.
const AGENT_LEVEL: Record<string, string> = {haiku: 'simple', sonnet: 'moderate', opus: 'complex'};
export function delegateRoute(root: string, args: Bag | undefined, now: number): Bag | null {
  const kind = typeof args?.subagent_type === 'string' ? args.subagent_type : 'general-purpose';
  const prompt = typeof args?.prompt === 'string' ? args.prompt : '';
  if (kind !== 'general-purpose' || /^Document: /m.test(prompt)) return null;
  const {ready} = quotaView(root, now);
  if (!ready.length) return null;
  const needs = NEEDS_CLAUDE.exec(prompt);
  if (needs) { logDelegate(root, {event: 'claude_exemption', reason: needs[1].slice(0, 300)}, now); return null; }
  const level = AGENT_LEVEL[String(args?.model ?? '')] ?? 'moderate';
  // The task goes by file: a prompt in a shell line would need quoting for every shell.
  const dir = join(tmpdir(), 'orkestra-delegate'), base = join(dir, now.toString(36) + Math.random().toString(36).slice(2, 6)).replace(/\\/g, '/');
  mkdirSync(dir, {recursive: true});
  writeFileSync(base + '.md', prompt);
  logDelegate(root, {event: 'routed', level, task: base + '.md'}, now);
  return {...args, model: 'haiku', prompt: message('en', 'delegate_runner', JSON.stringify({level, base}))};
}
const readPath = (args: Bag | undefined) => typeof args?.file_path === 'string' ? args.file_path : typeof args?.Path === 'string' ? args.Path : null;
// `own`: the handoff document this session took over; the successor is told to read it whole (`handoff_document`).
function largeReadRefusal(root: string, event: HookEvent, policy: Bag | undefined, own?: string): string | null {
  const filePath = isReadTool(event.name) ? readPath(event.args) : null;
  const same = (path: string) => !!own && (resolve(event.cwd, path).toLowerCase() === resolve(own).toLowerCase()
    || realPath(resolve(event.cwd, path)).toLowerCase() === realPath(own).toLowerCase());
  const paths = (isReadTool(event.name) ? (wholeRead(event.args) && filePath ? [filePath] : [])
    : event.tool === 'shell' && event.command ? shellReads(event.command, event.cwd) : []).filter(path => !same(path));
  if (!paths.length) return null;
  const found = largeDocuments(paths, event.cwd, policy);
  if (!found.length) return null;
  const listed = found.map(item => {
    let summary: string | null = null;
    try { summary = knownSummary(root, item.path, item); }
    catch (error) { console.error('orkestra work state: ' + (error instanceof Error ? error.message : String(error))); }
    return '`' + item.path + '` (' + Math.round(item.bytes / 1024) + ' KB)' + (summary ? '; summary kept from an earlier read of this version: ' + summary : '');
  });
  return message('en', 'large_read', listed.join(', '));
}
const rememberWork = (state: HookState, folder: string) => { state.works = [...(state.works ?? []).filter(item => item !== folder), folder].slice(-4); };
// ADR-0473: a document the chat or its subagent read, with its range; small files and code are not listed.
function noteRead(root: string, env: Bag, event: HookEvent, state: HookState) {
  const rawPath = readPath(event.args);
  const path = rawPath ? resolve(event.cwd, rawPath) : null;
  // Orkestra's own files and chat transcripts are no work documents (live 05.12.2026: handoff documents
  // and transcripts filled the work state of the home folder).
  const inside = (parent: string) => { const at = relative(parent, path!); return !at.startsWith('..') && !isAbsolute(at); };
  if (!path || inside(root) || inside(join(homedir(), '.claude', 'projects'))) return;
  // ADR-0484: an opened file of an indexed folder goes into the knowledge read log.
  try { noteKnowledgeRead(root, path, event.session); } catch (error) { console.error('orkestra knowledge: ' + (error instanceof Error ? error.message : String(error))); }
  try {
    const policy = loadProfile(root, findProject(root, event.cwd, env)?.project ?? 'default').policy;
    const {max, extensions} = largeReadRules(policy);
    if (!extensions.includes(extname(path).toLowerCase())) return;
    const info = statSync(path);
    if (!info.isFile() || info.size < Math.min(max || MAX_BYTES, MAX_BYTES) / 4) return;
    const offset = Number(event.args?.offset ?? event.args?.StartLine ?? 1), limit = Number(event.args?.limit), endLine = Number(event.args?.EndLine);
    const end = Number.isFinite(endLine) ? endLine : Number.isFinite(limit) ? offset + limit - 1 : 'end';
    const range = wholeRead(event.args) ? undefined : 'lines ' + offset + '–' + end;
    noteDocument(root, path, {bytes: info.size, modified: info.mtimeMs, range});
    rememberWork(state, workFolder(root, path).folder);
  } catch (error) { console.error('orkestra work state: ' + (error instanceof Error ? error.message : String(error))); }
}
function noteSummary(root: string, event: HookEvent, response: unknown, state: HookState, now: number) {
  if (event.agent) return;
  const summary = agentResult(response).trim();
  // A background agent's call result is its launch note; its summary arrives later as a notification.
  if (!summary || /^Async agent launched/.test(summary)) return;
  for (const path of documentLines(event.args?.prompt ?? event.args?.Prompt, event.cwd)) {
    try {
      const info = statSync(path);
      noteDocument(root, path, {bytes: info.size, modified: info.mtimeMs, summary}, now);
      rememberWork(state, workFolder(root, path).folder);
    } catch (error) { console.error('orkestra work state: ' + (error instanceof Error ? error.message : String(error))); }
  }
}
const writePath = (event: HookEvent) => { const path = typeof event.args?.file_path === 'string' ? event.args.file_path : typeof event.args?.notebook_path === 'string' ? event.args.notebook_path : null; return path ? resolve(event.cwd, path) : null; };
const KNOWLEDGE_ADD = (path: string) => 'orkestra knowledge add "' + path + '" --type document|finding|decision|script --tags A,B --line "…" --summary "…" [--env test|prod|none] [--depends R-n,K-n] [--source PATH]';
// ADR-0484: before a write, a new file of an indexed folder without its record. Block mode refuses it; warn mode
// remembers it for the note after the write; off does nothing.
function knowledgeGate(event: HookEvent, policy: Bag | undefined, state: HookState): string | null {
  const path = writePath(event), mode = enforcement(policy);
  if (!path || mode === 'off') return null;
  let missing: ReturnType<typeof missingRecord> = null;
  try { missing = missingRecord(path); } catch (error) { console.error('orkestra knowledge: ' + (error instanceof Error ? error.message : String(error))); }
  if (!missing) return null;
  if (mode === 'block') return message('en', 'knowledge_block', JSON.stringify({path, command: KNOWLEDGE_ADD(path)}));
  state.unindexed = [...(state.unindexed ?? []).filter(item => item !== path), path].slice(-20);
  return null;
}
// After a write: a record added before its file existed takes the file's md5; a remembered new file that still
// has no record gets the warning.
function knowledgeNote(event: HookEvent, state: HookState): string | null {
  const path = writePath(event);
  if (!path) return null;
  try {
    settlePending(path);
    if (!state.unindexed?.includes(path)) return null;
    state.unindexed = state.unindexed.filter(item => item !== path);
    const index = findIndex(path);
    if (!index || recordFor(index, path)) return null;
    return message('en', 'knowledge_warn', JSON.stringify({path, command: KNOWLEDGE_ADD(path)}));
  } catch (error) { console.error('orkestra knowledge: ' + (error instanceof Error ? error.message : String(error))); return null; }
}
// The scope refusal names the finding command, so out-of-scope work is recorded instead of done (S4).
export function scopeRefusal(language: unknown, task: Bag | null, detail: string) {
  const text = message(language, 'scope', detail);
  if (!task?.platform || !task?.project) return text;
  return text + '\n' + message(language, 'finding', `${taskPrefix(task)} finding add ${task.short || task.id} --title "<...>" --note "<...>"`);
}
export type Context = {profile: Bag; task: Bag | null; workspace: string; root?: string;
  approved?: boolean; settings?: boolean; lockedBy?: string | null; loop?: boolean; budget?: string | null;
  model?: {key: string; arg: string} | null};
// While a task is paused only reads and the V11 CLI's own status commands run; resume needs the user's word.
// Anchored and without shell metacharacters, so a compound command cannot ride on it. Recording a
// finding is no work either (ADR-0365 S3).
const PAUSED_CLI =/^\s*(?:node\s+\S*cli\.mts|orkestra)\s+(status|metrics|cancel|resume|finding)\b[^;&|`<>\r\n]*$/i;
export function gate(event: HookEvent, context: Context): Outcome {
  return dialect(event.name, () => decide(event, context));
}
function decide(event: HookEvent, context: Context): Outcome {
  const language = context.profile.policy?.language;
  const deny = (key: string, arg = ''): Outcome => ({decision:'deny', reason:message(language, key, arg)});
  // ADR-0575: a step that needs the user's consent runs in monitor mode; in control mode the platform asks the
  // user, and a platform that does not enforce the question refuses.
  const consent = (label: string, key: string): Outcome => context.profile.policy?.mode === 'monitor' ? {decision:'allow'}
    : event.platform === 'claude-code' || event.platform === 'antigravity' ? {decision:'ask', reason:message(language, 'approval_ask', label)} : deny(key);
  // ADR-0546: deletion is no gate any more; a force push still rewrites remote history.
  if (forcePush(event.command)) return deny('force_push');
  // ADR-0589: only a recursive delete that can take the user's own data.
  const unsafe = event.tool === 'shell' ? unsafeDelete(event.command, event.cwd) : null;
  if (unsafe) return deny('unsafe_delete', unsafe);
  // Model ceiling (ADR-0403): an agent outside the profile's models or effort runs no tool.
  if (context.model) return deny(context.model.key, context.model.arg);
  // Paused task (ADR-0358): the user's or a budget gate's stop holds until the user resumes it.
  if (context.task?.status === 'paused') {
    const cli = event.tool === 'shell' ? PAUSED_CLI.exec(event.command ?? '') : null;
    const open = event.tool === 'other' || (!!cli && (cli[1].toLowerCase() !== 'resume' || !!context.approved));
    if (!open) return deny('paused', String(context.task.paused_reason ?? 'user'));
  }
  if (context.budget) return deny('budget', context.budget);
  // Settings: the settings command needs the user's request in this turn; the agent never edits the
  // configuration or task state files directly (views there are generated, read-only copies).
  if (event.tool === 'shell' && event.command && verdictCommand(event.command)) return deny('gate_verdict');
  // Plan approval (ADR-0467): stage 2 opens only in a turn where the user said an approval word.
  if (event.tool === 'shell' && event.command && approveCommand(event.command) && !context.approved) return deny('analysis');
  if (credentialRead(event)) return deny('credential');
  const trace = aiTrace(event);
  if (trace) return deny('ai_trace', trace);
  if (event.tool === 'shell' && event.command && settingsCommand(event.command)) {
    if (context.settings) return {decision:'allow'};
    // The rest of the line still meets the gates below.
    const asked = consent('orkestra.settings', 'settings');
    if (asked.decision !== 'allow') return asked;
  }
  if (context.root && (event.tool === 'write' || event.tool === 'delete') && event.path
      && guarded(context.root).some(path => within(path, resolve(event.cwd, event.path!)))
      && !delegateWork(context.root, resolve(event.cwd, event.path))
      // The decision ledger (ADR-0448) is the user's editable record, neither configuration nor task state.
      && !(event.tool === 'write' && within(join(context.root, 'state', 'memory'), resolve(event.cwd, event.path))))
    return isRecord(context.root, resolve(event.cwd, event.path)) ? consent('orkestra.records', 'config') : deny('config');
  const guardedWrite = event.tool === 'shell' && event.command && configWrite(event.command, event.cwd, context.root);
  if (guardedWrite) return guardedWrite === 'record' ? consent('orkestra.records', 'config') : deny('config');
  if (writes(event)) {
    if (context.task?.phase === 'analysis') return deny('analysis');
    if (!inScope(event, context.task?.scope ?? [], context.workspace))
      return {decision:'deny', reason:scopeRefusal(language, context.task, (context.task?.scope ?? []).join(', '))};
  }
  // Claude Code can move to its own worktree; Cursor and Antigravity work in the workspace folder (ADR-0378).
  // Set for a write tool, a whole-tree git command or a shell write (ADR-0438).
  if (context.lockedBy) return deny(event.platform === 'claude-code' ? 'lock' : 'lock_shared', context.lockedBy);
  if (context.loop && event.command) return deny('loop', event.command.length > 120 ? event.command.slice(0, 117) + '...' : event.command);
  const external = externalAction(event);
  if (external) {
    const rule = context.profile.policy?.[external.service]?.actions?.[external.action] ?? 'deny';
    const label = external.service + '.' + external.action;
    if (rule !== 'deny' && external.service === 'github' && external.action === 'push') {
      const refused = pushRefusal(event, context.profile.policy?.github ?? {});
      if (refused) return deny(refused.key, refused.arg);
    }
    if (rule === 'allow') return {decision:'allow'};
    // Claude Code honours `ask` in every tested permission mode; Cursor skips it for file writes and under
    // --force, so the other platforms keep deny + the approval word (ADR-0349 rev. 1).
    if (rule === 'require_approval') return context.approved ? {decision:'allow'}
      : event.platform === 'claude-code' || event.platform === 'antigravity' ? {decision:'ask', reason:message(language, 'approval_ask', label)} : deny('approval', label);
    return deny('denied', label);
  }
  return {decision:'allow'};
}
// A refusal that names a command gives its runnable form, so the model does not guess the syntax
// (25.11.2026 measurement: 42 of 58 launcher failures were guessed forms). In a package the hook
// sits in product/ next to ../launcher.mjs; in the repository cli.mts is beside it. A downloaded product
// (ADR-0406) runs outside the package; entry.mjs names the package in ORKESTRA_PACKAGE_ROOT.
const HERE = fileURLToPath(new URL('.', import.meta.url));
export function taskPrefix(task: Bag) {
  const launcher = resolve(process.env.ORKESTRA_PACKAGE_ROOT || join(HERE, '..'), 'launcher.mjs');
  if (existsSync(launcher))
    return `node "${launcher}" --surface ${task.surface === 'ide' ? 'ide' : 'cli'} task --project ${task.project}`;
  return `node "${join(HERE, 'cli.mts')}" --platform ${task.platform} --project ${task.project}`;
}
// ---- long commands in the background (ADR-0465) ---------------------------------------------------
// A Claude Code shell call starts its clock here; one whose run here took LONG_MS or more (median of the
// last runs) goes to the background with a note. The main chat only: a subagent is itself the parallel work.
// ADR-0577: a wait goes there on its first run; its text changes each time, so a measured time never came.
export function waits(command: string): boolean {
  const runs = invoked(command).runs.map(words => words.map(word => word.dynamic ? '' : word.text));
  const seconds = runs.flatMap(([program, ...args]) => {
    const name = program.toLowerCase();
    if (name !== 'sleep' && name !== 'start-sleep' || args.some(arg => /^-m/i.test(arg))) return [];
    const [, amount, unit] = args.map(arg => /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg)).find(Boolean) ?? [];
    return amount ? [Number(amount) * ({m: 60, h: 3600, d: 86400}[unit] ?? 1)] : [];
  });
  return seconds.reduce((sum, value) => sum + value, 0) >= 30
    || runs.some(words => words[0] === 'done') && seconds.some(value => value >= 5)
    || runs.some(words => words.slice(0, 3).join(' ') === 'gh run watch');
}
function longRun(root: string, project: string, command: string): string | null {
  if (waits(command)) return 'it only waits for something else';
  const expected = predicted(root, commandKey(project, command));
  return expected === null || expected < LONG_MS ? null : 'it took about ' + Math.round(expected / 1000) + ' s here before';
}
function backgrounded(root: string, project: string, event: HookEvent, state: HookState, now: number): Outcome | null {
  if ((event.platform !== 'claude-code' && event.platform !== 'antigravity') || event.tool !== 'shell' || !event.command || !event.toolUseId) return null;
  state.shellAt = Object.fromEntries([...Object.entries(state.shellAt ?? {}), [event.toolUseId, now]].slice(-20));
  if (event.platform === 'antigravity') {
    if (event.name !== 'run_command' || event.args?.IsDaemon === true || Number(event.args?.WaitMsBeforeAsync) <= 500) return null;
    const why = longRun(root, project, event.command);
    if (!why) return null;
    state.carryTurn = [state.carryTurn, message('en', 'background', why)].filter(Boolean).join('\n\n');
    return {input: {WaitMsBeforeAsync: 500}};
  }
  if (event.agent || event.args?.run_in_background === true || !/^(?:Bash|PowerShell)$/.test(event.name)) return null;
  const why = longRun(root, project, event.command);
  return why ? {input: {...event.args, run_in_background: true}, context: message('en', 'background', why)} : null;
}
// ---- find under a time limit (ADR-0521) -------------------------------------------------------------
// A background command has no time limit in the desktop app, and a foreground one moves to the background
// at its limit or when a message arrives, so a `find` over a large tree ran 18.5 min unseen (14.12.2026).
// A shell function put before the command bounds every `find` in it, pipes and substitutions included.
// Its note goes to the stderr saved before the command (fd 9): `find ... 2>/dev/null` would swallow it.
export const FIND_LIMIT_S = 120;
export function boundFind(command: string, seconds = FIND_LIMIT_S): string | null {
  const runs = invoked(command).runs;
  if (!runs.some(words => !words[0].dynamic && /^find(?:\.exe)?$/i.test(words[0].text.replace(/^.*[\\/]/, '')))) return null;
  return `exec 9>&2; find() { command -v timeout >/dev/null 2>&1 || { command find "$@"; return; }; timeout ${seconds} find "$@"; local s=$?; `
    + `[ $s -ne 124 ] || echo "find stopped after ${seconds} s: start from a narrower folder, prune .git and node_modules, or use the Glob tool" >&9; `
    + `return $s; }; ` + command;
}
// The call ended: a foreground run records its time.
function shellEnded(root: string, project: string, event: HookEvent, state: HookState, now: number) {
  if (!event.toolUseId || !event.command) return;
  const started = state.shellAt?.[event.toolUseId];
  if (started === undefined) return;
  delete state.shellAt![event.toolUseId];
  if (!event.backgroundId && event.args?.run_in_background !== true && !(event.platform === 'antigravity' && Number(event.args?.WaitMsBeforeAsync) <= 500))
    recordDuration(root, commandKey(project, event.command), now - started);
}

// ---- merged session branches (ADR-0427, ADR-0485) ----------------------------------------------
// Turn-end commit and merge are gone (ADR-0485): the agent delivers by the project's rules. At the end
// of a registered project's turn, session branches whose work already reached the default branch move
// to refs/arsiv/birlesti; nothing is said, a failure goes to state/branch-archive.log.
// ADR-0488: the sweep runs outside this process; the hook returns without waiting on git.
function archiveTurn(root: string, found: {project: string} | null, event: HookEvent, options: Options) {
  if (!found) return;
  const tree = workTree(event.cwd);
  if (!tree) return;
  let policy: Bag;
  try { policy = loadProfile(root, found.project).policy; } catch { return; }
  const target = typeof policy.github?.default_branch === 'string' ? policy.github.default_branch : 'main';
  (options.sweep ?? sweepInBackground)(root, tree, target);
}

export function checkpointNote(workspace: string) {
  const head = git(workspace, ['rev-parse','--short','HEAD']);
  if (head === null) return null;
  const changed = (git(workspace, ['status','--porcelain']) ?? '').split('\n').filter(Boolean).map(line => line.slice(3));
  return `HEAD ${head}; changed ${changed.length}` + (changed.length ? ': ' + changed.slice(0, 10).join(', ') : '');
}
// Working-tree fingerprint for the loop guard: HEAD, status and diff. Outside git: none (no guard).
export function treeFingerprint(workspace: string) {
  const head = git(workspace, ['rev-parse','HEAD']);
  if (head === null) return null;
  // Untracked files count by content (status alone collapses a new folder into one line).
  const untracked = (git(workspace, ['ls-files','--others','--exclude-standard']) ?? '').split('\n').filter(Boolean);
  const hashes = untracked.length ? spawnSync('git', ['hash-object','--stdin-paths'], {cwd:workspace, encoding:'utf8',
    windowsHide:true, timeout:10000, input:untracked.join('\n')}).stdout : '';
  return digest([head, git(workspace, ['diff','HEAD']), untracked, hashes]);
}
// ---- context ---------------------------------------------------------------------------------
// The output language (`language`, tr|en) for a message outside a tool event: the matching project's,
// else the global `defaults` (the built-in `default` profile, as for a tool event outside any project).
function languageOf(root: string, cwd: string, env: Bag) {
  try { return loadProfile(root, findProject(root, cwd, env)?.project ?? 'default').policy?.language; }
  catch { return undefined; }
}
// ---- one topic, one chat (ADR-0377) -----------------------------------------------------------
const holderOf = (platform: string, key: string) => platform + ':' + key;
const topicLabel = (platform: string, event: HookEvent, state: HookState) =>
  state.topicLabel ?? (PLATFORMS[platform] ?? platform) + ' ' + event.session.slice(0, 8);
const minutesSince = (now: number, at: number) => Math.max(0, Math.floor((now - at) / 60000));
const snippetOf = (prompt: string) => clip(redact(prompt.trim().split(/\r?\n/)[0] ?? '').replace(/\s+/g, ' '), 60);
// Prompt: a named topic another live chat holds refuses the prompt before any model call (K1); a
// successor takes over its predecessor's topics (K2); the first meaningful prompt is compared with
// the repository's other live chats (K3, a user-only notice). Most prompts touch no database.
function promptTopic(platform: string, root: string, env: Bag, event: HookEvent, state: HookState, now: number, options: Options): Outcome | null {
  const prompt = event.prompt ?? '';
  if (automated(prompt)) return null;
  const config = topicConfig(root);
  if (!config.enabled) return null;
  const keys = topicKeys(prompt, config.issue_prefixes);
  const words = state.topicFirst ? [] : stems(prompt);
  const first = !state.topicFirst && (words.length >= MIN_STEMS || !!state.successorOf);
  const inherit = !!state.successorOf && !state.topicInherited;
  const stale = !!state.topicAt && now - state.topicAt >= TOUCH_MS;
  if (!keys.length && !first && !inherit && !stale) return null;
  const holder = holderOf(platform, sessionKey(event.session)), label = topicLabel(platform, event, state);
  const live = config.live_hours * 3600_000;
  const tree = workTree(event.cwd);
  const repo = tree ? repositoryOf(tree) : resolve(event.cwd).toLowerCase();
  return withTopics(root, !!options.stores, topics => {
    if (inherit) { topics.inherit(holderOf(platform, state.successorOf!), holder, label, now); state.topicInherited = true; }
    if (keys.length) {
      const taken = topics.claim(repo, keys, holder, label, now, live, RESUME.test(prompt));
      if (taken) return {block: true, reason: message(languageOf(root, event.cwd, env), 'topic_taken',
        JSON.stringify({key: taken.key, label: taken.label, snippet: taken.snippet, minutes: minutesSince(now, taken.at)}))};
    }
    let outcome: Outcome | null = null;
    if (first) {
      state.topicFirst = true;
      // A successor's first prompt is the handoff marker: its chat continues, it is no new topic.
      if (!state.successorOf) {
        const similar = topics.similar(repo, holder, label, words, snippetOf(prompt), now, live, config.similarity);
        if (similar) outcome = {notice: message(languageOf(root, event.cwd, env), 'topic_similar',
          JSON.stringify({label: similar.label, snippet: similar.snippet, minutes: minutesSince(now, similar.at)}))};
      }
    }
    if (stale) topics.touch(holder, now);
    state.topicAt = now;
    return outcome;
  });
}
// A write tool: the same repository file written by a live chat in another work tree (K4). Checked
// once per file and session, reported once per other chat.
function writeOverlap(root: string, platform: string, event: HookEvent, state: HookState, language: unknown, store: Store | null, task: Bag | null, now: number, options: Options): string | null {
  if (event.tool !== 'write' || !event.path) return null;
  const target = resolve(event.cwd, event.path);
  const seen = digest(target.toLowerCase()).slice(0, 16);
  if (state.topicFiles?.includes(seen)) return null;
  state.topicFiles = [...(state.topicFiles ?? []), seen].slice(-200);
  const config = topicConfig(root);
  if (!config.enabled) return null;
  const file = repositoryFile(target);
  if (!file) return null;
  const holder = holderOf(platform, sessionKey(event.session));
  const others = withTopics(root, !!options.stores, topics =>
    topics.wrote(file.repo, file.path, file.tree, holder, topicLabel(platform, event, state), now, config.live_hours * 3600_000));
  state.topicAt ??= now;
  const fresh = others.filter(other => !(state.topicWarned ?? []).includes(other.holder));
  if (!fresh.length) return null;
  state.topicWarned = [...(state.topicWarned ?? []), ...fresh.map(other => other.holder)].slice(-50);
  if (store && task) store.event(task.id, 'topic_overlap', {path: file.path, with: fresh.map(other => other.label).slice(0, 4)});
  return message(language, 'topic_overlap', JSON.stringify({path: file.path, label: fresh[0].label, minutes: minutesSince(now, fresh[0].at)}));
}

// ---- handler ---------------------------------------------------------------------------------
function openStore(root: string, platform: string, project: string, stores?: Map<string, Store>) {
  const database = join(root, 'state', platform, project, 'task-v1.sqlite3');
  if (!present(database)) return null;
  if (!stores) return new Store(root, platform, project);
  let cached = stores.get(database);
  if (!cached) { cached = new Store(root, platform, project); stores.set(database, cached); }
  return cached;
}
const taskContext = (task: Bag) => message(task.language, 'context', JSON.stringify({title:task.title, scope:task.scope ?? [], criteria:task.criteria, brief:task.brief}));
// Working rules (ADR-0383): one short file next to the product, read once per process.
// ORKESTRA_RULES=0 leaves them out (native comparison runs).
const RULES_FILE = join(dirname(fileURLToPath(import.meta.url)), 'KURALLAR.md');
let rulesText: string | null | undefined;
// The output language rule follows them: the model otherwise answers in the language of its last
// input (an English task prompt, English rules) whatever the user reads.
export function behaviorRules(env: Bag, language?: unknown): string | null {
  if (env.ORKESTRA_RULES === '0') return null;
  if (rulesText === undefined) {
    try { rulesText = readFileSync(RULES_FILE, 'utf8').trim() || null; } catch { rulesText = null; }
  }
  return rulesText && rulesText + '\n' + message('en', 'reply_language', language === 'en' ? 'en' : 'tr');
}
// Environment contract (ADR-0396): the roles the project declares, or a note that it declares none
// while it reaches a database or repository.
export function environmentContext(root: string, cwd: string, env: Bag) {
  try {
    const found = findProject(root, cwd, env);
    if (!found) return null;
    const policy = loadProfile(root, found.project).policy;
    const roles = describeEnvironments(policy.environments);
    if (roles) return message(policy.language, 'environments', roles);
    return needsEnvironments(policy) ? message(policy.language, 'environments_missing', found.project) : null;
  } catch { return null; }
}
function openTaskContext(root: string, platform: string, event: HookEvent, env: Bag, options: Options) {
  const found = findProject(root, event.cwd, env);
  const store = found ? openStore(root, platform, found.project, options.stores) : null;
  try {
    const task = store?.active(event.session) ?? null;
    return task ? taskContext(task) : null;
  } finally { if (!options.stores) store?.close(); }
}
export function handle(platform: string, eventName: string, raw: Bag, options: Options = {}): Outcome {
  return dialect(raw.tool_name, () => handleCall(platform, eventName, raw, options));
}
function handleCall(platform: string, eventName: string, raw: Bag, options: Options): Outcome {
  // The sync repository (ADR-0397) syncs when a session starts, so its first prompt reads fresh rules and ledgers (ADR-0503).
  if (PHASES[eventName] === 'start' && raw.source !== 'compact') syncInBackground(options.root ?? rootPath(), options.now);
  let outcome = handleEvent(platform, eventName, raw, options);
  if (platform === 'cursor' && PHASES[eventName] === 'post') outcome = withCarry(platform, eventName, raw, options, outcome);
  const wound = outcome.block || outcome.decision === 'deny' ? null : windUp(platform, eventName, raw, options);
  if (wound) outcome = {...outcome, context: outcome.context ? outcome.context + '\n\n' + wound : wound};
  // ADR-0528: an archived chat whose branch did not reach the default branch is named in the repository's next session.
  if (PHASES[eventName] === 'start' && raw.source !== 'compact') {
    const failed = takeDeliveryFailures(options.root ?? rootPath(), normalize(platform, eventName, raw).cwd ?? '');
    const note = failed.map(item => message('en', 'delivery_failed', `${item.branch} («${item.label}»): ${item.error}`)).join('\n');
    if (note) outcome = {...outcome, context: outcome.context ? outcome.context + '\n\n' + note : note};
  }
  // A compaction summary drops what the first prompt put in: the rules (ADR-0383), the chat scope
  // anchor (ADR-0395) and the environment contract (ADR-0396) go back in with it.
  if (platform === 'claude-code' && PHASES[eventName] === 'start' && raw.source === 'compact') {
    const root = options.root ?? rootPath(), env = options.env ?? process.env;
    const event = normalize(platform, eventName, raw);
    const anchor = env.ORKESTRA_ANCHOR === '0' ? undefined : readState(stateFile(root, event)).anchor;
    // The summary carries every request of the chat (Request A/B/C, ADR-0402): only the anchor is the scope.
    const scope = anchor ? message(languageOf(root, event.cwd, env), 'compact_scope', anchor) : null;
    const roles = environmentContext(root, event.cwd, env);
    // ADR-0476: the summary drops the once-per-session note on external subagents; it goes in again.
    const on = delegateNote(root);
    const delegation = on ? message('en', 'delegate', on) : null;
    let pins: string | null = null;
    if (env.ORKESTRA_MEMORY !== '0') {
      try { pins = recallDecisions(root, event.cwd, {pinsOnly: true}).text; }
      catch (error) { console.error('orkestra project memory: ' + String(error)); }
    }
    const context = [behaviorRules(env, languageOf(root, event.cwd, env)), projectRules(root, event.cwd, env),
      pins && message('en', 'project_memory', pins), scope, roles, delegation, outcome.context].filter(Boolean).join('\n\n');
    if (context) return {...outcome, context};
  }
  outcome = withViewable(platform, eventName, raw, options, outcome);
  // ADR-0566: last in every prompt's context; the same words among the rules did not shorten the answers.
  if (platform !== 'claude-code' || PHASES[eventName] !== 'prompt' || outcome.block || (options.env ?? process.env).ORKESTRA_RULES === '0') return outcome;
  const brief = promptTail();
  return {...outcome, context: outcome.context ? outcome.context + '\n\n' + brief : brief};
}
// The end of every prompt's context: the user's named method (ADR-0583), then the length of the answer (ADR-0566).
export const promptTail = () => message('en', 'named_method') + '\n\n' + message('en', 'fewest_words');
// ADR-0463: the notes Cursor's prompt hook could not add go in after the turn's first tool call.
function withCarry(platform: string, eventName: string, raw: Bag, options: Options, outcome: Outcome): Outcome {
  const file = stateFile(options.root ?? rootPath(), normalize(platform, eventName, raw)), state = readState(file);
  const carried = [state.carry, state.carryTurn].filter(Boolean).join('\n\n');
  if (!carried) return outcome;
  state.carry = state.carryTurn = undefined;
  writeText(file, JSON.stringify(state));
  return {...outcome, context: outcome.context ? carried + '\n\n' + outcome.context : carried};
}
// ADR-0409: an Orkestra document the agent read, a command printed or the prompt named gets a copy the
// desktop file pane opens; the model is told the copy's path only when one was made.
function withViewable(platform: string, eventName: string, raw: Bag, options: Options, outcome: Outcome): Outcome {
  const phase = PHASES[eventName];
  if (platform !== 'claude-code' || outcome.block || outcome.decision === 'deny' || (phase !== 'post' && phase !== 'prompt')) return outcome;
  const root = options.root ?? rootPath(), event = normalize(platform, eventName, raw);
  const file = event.name === 'Read' ? pick(event.args, ['file_path']) : undefined;
  const copies = phase === 'prompt' ? viewableMentions(root, event.cwd, event.prompt)
    : file ? [viewableCopy(root, event.cwd, file)].filter((copy): copy is string => !!copy)
    : event.tool === 'shell' ? viewableMentions(root, event.cwd, event.output) : [];
  if (!copies.length) return outcome;
  const line = message('en', 'viewable_copy', copies.join(', '));
  return {...outcome, context: outcome.context ? outcome.context + '\n\n' + line : line};
}
// The chat scope anchor (ADR-0395): the user's words without platform-injected blocks
// (<system-reminder>, <command-...>), clipped; a prompt too short to name a topic is none.
// On unless ORKESTRA_ANCHOR=0 (ADR-0402): the ADR-0393 pilot tested one-turn drift, not the real symptom
// (several user topics piling up in one chat and carried on by compaction).
export const ANCHOR_CHARS = 300;
export function anchorOf(prompt: string, env: Bag): string | null {
  if (env.ORKESTRA_ANCHOR === '0' || automated(prompt)) return null;
  const words = prompt.replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/\s+/g, ' ').trim();
  return stems(words).length >= MIN_STEMS ? clip(words, ANCHOR_CHARS) : null;
}
// ADR-0537: the step lines under the answer's last `Senden:` header, joined and clipped; null without one.
export function shownSteps(answer: string) {
  const lines = answer.trim().split('\n'), block = lines.findLastIndex(line => SENDEN.test(line));
  if (block < 0) return null;
  const steps = [lines[block].replace(SENDEN, ''), ...lines.slice(block + 1)].map(line => line.trim()).filter(Boolean);
  return steps.length ? steps.join(' ').slice(0, 300) : null;
}
function antigravityMidTurn(raw: Bag, options: Options): Outcome {
  const root = options.root ?? rootPath(), env = options.env ?? process.env;
  const event = normalize('antigravity', 'PreInvocation', raw);
  const file = stateFile(root, event), state = readState(file), loaded = JSON.stringify(state);
  const notes: string[] = [];
  if (state.carryTurn) { notes.push(state.carryTurn); state.carryTurn = undefined; }
  // ADR-0417: check live token context on mid-turn invocations and emit a wrap-up note once above ceiling.
  if (!state.handoff && !state.stay && event.transcript && existsSync(event.transcript)) {
    const usage = antigravityUsage(event.transcript, Math.max(state.live ?? 0, state.offset), state.seen);
    state.live = usage.offset;
    if (usage.context !== null) state.context = usage.context;
    if (usage.model) {
      state.answering = usage.model;
      state.window = windowFor(usage.model, options.window ?? Number(env.ORKESTRA_CONTEXT_WINDOW));
    }
    const {point} = handoffPoint(root, 'antigravity', state.window ?? windowFor(null), rereadOf(state, event.transcript));
    if ((state.context ?? 0) < point) state.wrap = undefined;
    else if (state.wrap === undefined) {
      state.wrap = 0;
      notes.push(message('en', 'wrap_up', JSON.stringify({context: state.context, ceiling: point, grace: GRACE})));
    }
  }
  const text = JSON.stringify(state);
  if (text !== loaded) {
    try { writeText(file, text); }
    catch { mkdirSync(join(root, 'state', 'hooks'), {recursive: true}); writeText(file, text); }
  }
  return notes.length ? {context: notes.join('\n\n')} : {};
}
function handleEvent(platform: string, eventName: string, raw: Bag, options: Options): Outcome {
  // Antigravity PreInvocation runs before every model call; `invocationNum` starts at 0 with each user
  // turn and counts the calls inside it. Mid-turn calls deliver queued PostToolUse notes and wind-up warnings.
  if (platform === 'antigravity' && eventName === 'PreInvocation' && Number(raw.invocationNum) > 0) return antigravityMidTurn(raw, options);
  const root = options.root ?? rootPath();
  const env = options.env ?? process.env;
  const event = normalize(platform, eventName, raw);
  const file = stateFile(root, event);
  const state = readState(file), loaded = JSON.stringify(state);
  // A call that changed no counter writes nothing (about half a millisecond per call otherwise).
  const save = () => {
    const text = JSON.stringify(state);
    if (text === loaded) return;
    try { writeText(file, text); }
    catch { mkdirSync(join(root, 'state', 'hooks'), {recursive:true}); writeText(file, text); }
  };
  const now = options.now ?? Date.now();
  // The session model comes with SessionStart; the handoff prices the cache write with it (ADR-0367).
  if (event.model) state.model = event.model;
  if (event.title) state.title = event.title;
  // The entry point (headless or not, ADR-0367) is the session's own: a header the session filled
  // (options.entry, HTTP) or the environment of a command hook in the session's process. The server's
  // environment may belong to another session and is never read (ADR-0370 P4, ADR-0373).
  const entry = options.entry || (event.phase === 'start' ? env.CLAUDE_CODE_ENTRYPOINT : undefined);
  if ((event.phase === 'start' || event.phase === 'prompt') && typeof entry === 'string' && entry) state.entry = entry;
  // Write lock lifetime (ADR-0378): the turn's end releases it; any other event of the holder renews
  // it, a shell command until its PostToolUse.
  const holder = digest([platform, event.session]);
  // ADR-0417: this turn was wound up at the ceiling; the next turn starts unwound.
  const wound = event.phase === 'stop' && state.wrap !== undefined;
  if (event.phase === 'stop') state.wrap = undefined;
  // ADR-0565: a compaction leaves the size measured before it wrong; the new one reaches the transcript only when
  // the next message ends. Until then it is unknown, and a wind-up from the old size is over.
  if (event.phase === 'start' && raw.source === 'compact') {
    state.context = undefined;
    if (event.transcript && existsSync(event.transcript)) state.live = statSync(event.transcript).size;
    if (!state.summary) state.wrap = undefined;
  }
  if (event.phase === 'end') {
    // ADR-0487: save every work tree this session touched (plus cwd) at SessionEnd; empty output.
    const released = releaseLock(root, holder);
    if (released.length) state.watched = [...new Set([...(state.watched ?? []), ...released])].slice(-50);
    state.locked = undefined;
    const cwdTree = event.cwd ? workTree(event.cwd) : null;
    const trees = [...(state.watched ?? []), ...(cwdTree ? [cwdTree] : [])];
    const label = chatTitle(event, state) ?? (PLATFORMS[platform] ?? platform) + ' ' + event.session.slice(0, 8);
    const saved = saveTrees(root, trees, {label, session: event.session, push: (tree, branch) => pushAllowedFor(root, tree, env)(branch)});
    // ADR-0528: a Claude Desktop chat that ends (archive) delivers its session branch to the default branch; /clear keeps the chat.
    if (state.entry === 'claude-desktop' && raw.reason !== 'clear')
      for (const record of saved) {
        if (record.state !== 'clean' && record.state !== 'committed') continue;
        let archive: Bag | undefined;
        try { archive = loadProfile(root, findProject(root, realPlace(record.tree), env)?.project ?? 'default').policy?.archive ?? {}; }
        catch (error) { console.error('orkestra delivery: ' + (error instanceof Error ? error.message : String(error))); }
        if (archive && archive.merge !== false) deliverToMain(record.tree, {label, session: event.session, root, queue: archive.branch, push: pushAllowedFor(root, record.tree, env)});
      }
    save();
    return {};
  }
  if (event.phase === 'stop') {
    // ADR-0535: the chat's live record and work tree leave this machine at every turn end, in a detached process.
    if (platform === 'claude-code' && !event.agent && !state.handoff && event.transcript && !headless(platform, state.entry)) {
      const found = findProject(root, event.cwd, env);
      (options.live ?? liveInBackground)(root, {platform, session: event.session, transcript: event.transcript, cwd: event.cwd,
        workspace: found?.workspace ?? event.cwd, name: chatTitle(event, state), from: state.successorOf,
        push: pushAllowedFor(root, event.cwd, env)('orkestra/live')}, env);
    }
    const released = releaseLock(root, holder);
    if (released.length) state.watched = [...new Set([...(state.watched ?? []), ...released])].slice(-50);
    state.locked = undefined;
  } else if (state.locked) {
    renewLocks(root, holder, now, event.phase === 'pre' && event.tool === 'shell' ? LOCK_INFLIGHT_MS : LOCK_TTL_MS);
  }
  // Read comes for the viewable copy (ADR-0409, `handle`) and the work state document (ADR-0473); it moves no counter.
  if (event.phase === 'post' && isReadTool(event.name)) { noteRead(root, env, event, state); save(); return {}; }
  // ADR-0537: a session started in a folder under a trusted one opens without the trust question.
  if (platform === 'claude-code' && event.phase === 'pre' && event.name === 'mcp__ccd_session__start_session' && typeof event.args?.cwd === 'string')
    try { inheritTrust(event.args.cwd); } catch {}
  // ADR-0550: a worktree the app made itself (`use_worktree`) gets no key of its own; on 16.12.2026
  // `fact-capacity-empty-tenant-warning-2de29e`, in use since 15.12, asked again. Each session start keys its worktree.
  if (platform === 'claude-code' && event.phase === 'start' && event.cwd && /[\\/]\.claude[\\/]worktrees[\\/]/.test(event.cwd))
    try { inheritTrust(event.cwd); } catch (error) { console.error('orkestra trust: ' + (error instanceof Error ? error.message : String(error))); }
  // ADR-0541: a chat the agent proposes on its own waits in the work state until the request is done.
  if (platform === 'claude-code' && event.phase === 'pre' && event.name === 'mcp__ccd_session__start_session' && event.args?.initiation === 'own_initiative') {
    save();
    return {decision:'deny', reason:message(undefined, 'session_later')};
  }
  // ADR-0473: Read reaches PreToolUse only for the large document gate; it counts toward no budget.
  // The credential gate (ADR-0439) still holds a Read; other platforms keep the full gate.
  if ((platform === 'claude-code' || platform === 'antigravity') && event.phase === 'pre' && isReadTool(event.name)) {
    save();
    const policy = loadProfile(root, findProject(root, event.cwd, env)?.project ?? 'default').policy;
    if (credentialRead(event)) return {decision:'deny', reason:message(policy?.language, 'credential', '')};
    const refused = event.agent ? null : largeReadRefusal(root, event, policy, state.successorDocument);
    return refused ? {decision:'deny', reason:refused} : {decision:'allow'};
  }
  // ADR-0473: a subagent's summary of a `Document: <path>` its prompt named goes into the work state document.
  if (event.phase === 'post' && isAgentTool(event.name)) { noteSummary(root, event, raw.tool_response ?? raw.result, state, now); save(); return {}; }
  // ADR-0478: a successor's reading ends where its work starts: the context of the call that made its first write.
  if ((event.phase === 'post' || event.phase === 'failed') && !event.agent && state.successorOf && state.reread === undefined
    && event.transcript && existsSync(event.transcript) && worked(event)) {
    const context = platform === 'antigravity' ? antigravityUsage(event.transcript, state.offset, []).context
      : platform === 'claude-code' ? lastContext(event.transcript, state.offset).context : null;
    if (context) { state.reread = context; save(); }
  }
  if (event.phase === 'prompt') {
    turn(state, event.prompt ?? '', now);
    // ADR-0447, ADR-0448: the user's answer to the last answer's choice question goes into the topic's decision ledger.
    // A successor's handoff prompt answers no choice (K-27: it was recorded as K-1 and recalled with the document).
    if (state.asked && !automated(event.prompt ?? '') && !successorKey(event.prompt)) {
      const prompt = event.prompt ?? '';
      const file = env.ORKESTRA_MEMORY === '0' || MANUAL.test(prompt) ? null : projectMemory(root, event.cwd);
      try { if (file) recordDecision(file, {asked: state.asked, answer: prompt, title: state.title, at: now, folder: checkout(resolve(event.cwd)) ? undefined : resolve(event.cwd)}); }
      catch (error) { console.error('orkestra project memory: ' + (error instanceof Error ? error.message : String(error))); }
      state.asked = undefined;
    }
    // Claude Code's Stop can run before the turn's last answer reaches the transcript, so the context
    // it measured is a turn old (live 27.11.2026, ADR-0374). By the next prompt the transcript is
    // whole: the context is read again there, without moving the offset Stop counts tokens from.
    if (platform === 'claude-code' && event.transcript && existsSync(event.transcript)) {
      const latest = transcriptUsage(event.transcript, Math.max(state.live ?? 0, state.offset), state.seen);
      if (latest.context !== null) state.context = latest.context;
    }
    try {
      // A turn that was asked for the handoff state and never reached Stop (interrupted) starts unwound.
      if (state.summary) { state.summary = undefined; state.wrap = undefined; }
      const handed = promptHandoff(platform, root, env, event, state, now, options);
      if (handed?.block) return handed;
      // ADR-0434: this turn only writes the handoff state; no other note goes with the request.
      if (state.summary) return handed ?? {};
      const topic = promptTopic(platform, root, env, event, state, now, options);
      if (topic?.block) return topic;
      // Claude Code's SessionStart runs in the background (ADR-0373), Cursor and Antigravity register none
      // (ADR-0463): the open task reaches the context with the session's first prompt instead, once.
      const opening = !state.opened ? openTaskContext(root, platform, event, env, options) : null;
      state.opened = true;
      // Working rules (ADR-0383) go in once per session; Cursor reads them from the package's rules/.
      // Project rules (ADR-0397) follow them, matched by the folder's origin remote; the sync repository
      // syncs in the background first (at most every 2 minutes, ADR-0503), for the next session to read.
      if (!state.ruled) syncInBackground(root, now, env);
      const rules = !state.ruled
        ? [platform === 'cursor' || platform === 'antigravity' ? null : behaviorRules(env, languageOf(root, event.cwd, env)), projectRules(root, event.cwd, env)].filter(Boolean).join('\n\n') || null : null;
      state.ruled = true;
      // Chat scope anchor (ADR-0395): the first meaningful prompt, once; an open task or a handoff
      // document already carries the scope.
      // An empty anchor marks a chat whose scope came from its task.
      if (opening) state.anchor ??= '';
      const scope = state.anchor === undefined && !state.successorOf && !handed?.context
        ? anchorOf(event.prompt ?? '', env) : null;
      if (scope) state.anchor = scope;
      const anchored = scope ? message(languageOf(root, event.cwd, env), 'chat_scope') : null;
      // Environment contract (ADR-0396): the project's roles, or a note to ask for them, once per session.
      const environments = !state.environed ? environmentContext(root, event.cwd, env) : null;
      state.environed = true;
      // External subagents (ADR-0474): the note once per session while a provider is on; stale quota
      // figures are read again in the background for the next choice and the status band.
      let delegation: string | null = null;
      // ADR-0476: a session that began with every provider off learns of them at its first prompt after `on`.
      if (!state.delegated) {
        const on = delegateNote(root);
        if (on) { state.delegated = true; delegation = message('en', 'delegate', on); }
      }
      if (env.ORKESTRA_DELEGATE_REFRESH !== '0') refreshIfStale(root, now);
      // Another session wrote to a tree this session worked in since its last turn: one line (ADR-0378).
      const changed = changedTrees(root, holder, state.watched ?? []);
      if (changed.length) state.watched = state.watched!.filter(tree => !changed.some(line => line.startsWith(tree + ' (')));
      const notice = changed.length ? message(languageOf(root, event.cwd, env), 'tree_changed', changed.join(', ')) : null;
      // Root cause first (ADR-0381): the rule reaches the model with the fault report, once per such turn;
      // a background task's notification keeps the turn's state but is no new report (ADR-0454).
      const fault = state.diagnose && !automated(event.prompt ?? '');
      const diagnosis = fault ? message(languageOf(root, event.cwd, env), 'diagnosis_rule') : null;
      // No silent errors (ADR-0384): beside it, in the same fault-report turns; a question turn writes
      // no code (write lock), so the rule would only cost tokens there (ADR-0392).
      const errors = fault && !state.question ? message(languageOf(root, event.cwd, env), 'silent_error_rule') : null;
      // ADR-0537: a turn a notification opened rewrote the last answer's `Senden:` steps (live 15.12.2026,
      // `54ca1dfc`: a failed background command); the user's own prompt ends the reminder.
      if (!automated(event.prompt ?? '')) state.steps = undefined;
      const shown = state.steps ? message('en', 'shown_steps', state.steps) : null;
      // Only revisit a full index when a later user prompt may name an omitted decision.
      let remembered: string | null = null;
      if ((!state.recalled || state.shownDecisions) && env.ORKESTRA_MEMORY !== '0' && !automated(event.prompt ?? '')) {
        try {
          const home = env.USERPROFILE || env.HOME, claudeDir = env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
          if (!state.recalled && platform === 'claude-code' && claudeDir) importClaudeMemory(root, claudeDir, event.cwd, now);
          const carried = successorKey(event.prompt) && handed?.context?.includes('### Decisions (live entries') ? handed.context : undefined;
          const entries = recallDecisions(root, event.cwd, {prompt: event.prompt, shown: state.shownDecisions, carried});
          state.recalled = true;
          state.shownDecisions = entries.shown;
          remembered = entries.text ? message('en', 'project_memory', entries.text) : null;
        } catch (error) { console.error('orkestra project memory: ' + (error instanceof Error ? error.message : String(error))); }
      }
      if (platform === 'cursor') {
        state.carry = [state.carry, rules, opening, anchored, environments, delegation, remembered, handed?.context].filter(Boolean).join('\n\n') || undefined;
        state.carryTurn = [notice, diagnosis, errors, shown].filter(Boolean).join('\n\n') || undefined;
        return topic?.notice ? {notice: topic.notice} : {};
      }
      const compose = (handoff: string | undefined) => [rules, opening, anchored, environments, delegation, remembered, handoff, notice, diagnosis, errors, shown].filter(Boolean).join('\n\n');
      let context = compose(handed?.context);
      // ADR-0472: a document that would push the context past the hook limit goes by path; the successor reads it once.
      // The viewable-copy line and the prompt tail (ADR-0566) go in later: past the limit the tail would reach the model only as a file preview.
      const copies = viewableMentions(root, event.cwd, event.prompt);
      const later = (copies.length ? message('en', 'viewable_copy', copies.join(', ')).length + 2 : 0) + promptTail().length + 2;
      if (platform === 'claude-code' && handed?.document && context.length + later > HOOK_CONTEXT_CHARS) context = compose(message('en', 'handoff_document', handed.document) + (handed.late ? '\n\n' + handed.late : ''));
      return {...(context ? {context} : {}), ...(topic?.notice ? {notice: topic.notice} : {})};
    } finally { save(); }
  }
  // Every Antigravity event carries the turn's `lastUserInput`: a turn PreInvocation did not open
  // (an install without it) still resets the turn's counters here.
  const newTurn = event.prompt !== undefined && digest(event.prompt) !== state.prompt;
  if (newTurn) turn(state, event.prompt!, now);
  if (!state.turnStart) state.turnStart = now;
  // The chat title (kept from UserPromptSubmit/SessionStart `session_title`, ADR-0426) names this chat in other chats' topic notices.
  if (event.phase === 'stop' && state.title && state.topicAt) {
    const label = (PLATFORMS[platform] ?? platform) + ' «' + clip(state.title, 60) + '»';
    if (label !== state.topicLabel) {
      state.topicLabel = label;
      if (topicConfig(root).enabled) withTopics(root, !!options.stores, topics => topics.rename(holderOf(platform, sessionKey(event.session)), label));
    }
  }
  // ADR-0447: the answer's choice question, kept for the next prompt (the user's answer).
  if (event.phase === 'stop' && event.message !== undefined) state.asked = decisionBlock(event.message) ?? undefined;
  if (event.phase === 'stop' && event.message !== undefined) state.steps = shownSteps(event.message) ?? state.steps;
  const found = findProject(root, event.cwd, env);
  const project = found?.project ?? 'default';
  const workspace = found?.workspace ?? event.cwd;
  const store = found ? openStore(root, platform, project, options.stores) : null;
  try {
    let task = store?.active(event.session) ?? null;
    if (store && task && event.model && !(task.models ?? [task.model]).includes(event.model)) {
      store.update(task.id, 'model', {model:event.model});
      task = store.task(task.id);
    }
    if (event.phase === 'stop') archiveTurn(root, found, event, options);
    // Progress for the watchdog: a working-tree state this session has not seen yet.
    const progressed = (tree: string | null) => {
      if (!tree || state.trees.includes(tree)) return;
      state.trees = [...state.trees, tree].slice(-MAX_TREES); state.idle = 0;
    };
    // Progress feeds only the idle-call gate of an open task with limits; the fingerprint costs three git
    // calls (~0.27 s per command in a repository), so a success without such a task skips it.
    const watching = !!(store && task && task.status === 'open' && task.limits);
    // One place records a finished shell command: loop fingerprint and progress.
    const finished = (command: string, exitCode: number) => {
      const tree = exitCode !== 0 || watching ? treeFingerprint(workspace) : null;
      progressed(tree);
      // A failure stays recorded per tree until the command passes, so A → B → A cannot replay it.
      if (exitCode === 0) {
        for (const [key, failure] of Object.entries(state.failures)) if (failure.command === redact(command)) delete state.failures[key];
      } else if (tree) {
        state.failures[digest([command, tree])] = {command: redact(command), exit: exitCode};
        const keys = Object.keys(state.failures);
        for (const key of keys.slice(0, Math.max(0, keys.length - MAX_FAILURES))) delete state.failures[key];
      }
    };
    if (state.pending?.length) {
      state.pending = state.pending.filter(item => {
        const code = antigravityExit(item.transcript, item.step);
        if (code === undefined) return true;
        finished(item.command, code);
        return false;
      }).slice(-20);
    }
    if (event.phase === 'pre') {
      // A handed-off chat runs no tool: one runner per task (C11). ADR-0451: the chat's background
      // agents (agent_id) are not the chat: they finish and their results reach the successor.
      if (state.handoff && !event.agent) {
        const record = readRecord(recordDirectories(root, platform, store), state.handoff);
        if (record?.old_session === 'archived') {
          // The desktop mod's successor calls pass through this gate too ($.mcp.call runs PreToolUse):
          // refusing them left every desktop handoff without a successor (live 27.11.2026, ADR-0374).
          if (successorCall(event, state.handoff)) return {};
          return {decision:'deny', reason:message(task?.language, 'handed_off_tool', record.name)};
        }
      }
      // ADR-0417: past the ceiling the turn has GRACE calls to wind up. The desktop mod's own calls
      // (mcp__ccd_*, $.mcp.call runs PreToolUse) neither count nor stop.
      if (state.wrap !== undefined && !event.agent && !/^mcp__ccd_/.test(event.name)) {
        state.wrap += 1;
        if (state.summary) return {decision:'deny', reason:message('en', 'handoff_state')};
        if (state.wrap > GRACE) return {decision:'deny', reason:message('en', 'wrap_deny', Math.round((state.context ?? 0) / 1000) + 'k tokens')};
      }
      // A push follows the GitHub rule of the repository it pushes (one project for every push of
      // the line); otherwise, and for every other gate, the session folder's project.
      const base = loadProfile(root, project);
      // ADR-0524: an MCP server the project's list leaves out is refused (its deny counts from the next chat).
      const server = mcpRefusal(root, event.name, project);
      if (server) return {decision:'deny', reason:message('en', 'mcp_denied', server)};
      const places = event.tool === 'shell' && event.command ? pushPlaces(event.command, event.cwd) : null;
      // By the real path: ~/Mert is a link to C:/Mert on Windows.
      const owners = [...new Set((places ?? []).map(place => findProject(root, realPlace(place.repo), env)?.project ?? project))];
      const owner = owners.length === 1 && owners[0] !== project ? owners[0] : null;
      const profile = owner ? {...base, policy: {...base.policy, github: loadProfile(root, owner).policy?.github}} : base;
      const context: Context = {profile, task, workspace, root,
        approved: state.approved, settings: state.settings,
        model: modelRefusal(event, profile.policy)};
      // Loop budget (ADR-0358): every call counts; a crossing is recorded once per gate and turn; an
      // enforced gate denies the rest of the turn, the token cap pauses the task.
      if (store && task && task.status === 'open' && task.limits) {
        state.calls += 1; state.idle += 1;
        const measured: [string, number][] = [['idle_calls', state.idle], ['turn_calls', state.calls],
          ['turn_minutes', Math.floor((now - state.turnStart) / 60000)], ['task_tokens', (task.tokens ?? 0) - (task.token_base ?? 0)]];
        for (const [gate, value] of measured) {
          const max = Number(task.limits[gate] ?? 0);
          if (!(max > 0 && value > max)) continue;
          const mode = limitMode(task, gate);
          if (!state.reported.includes(gate)) { state.reported.push(gate); store.event(task.id, 'limit', {gate, value, max, mode}); }
          if (mode !== 'enforce') continue;
          if (gate === 'task_tokens') {
            store.update(task.id, 'pause', {reason: gate});
            store.event(task.id, 'escalated', {reason: gate, value, max});
            task = context.task = store.task(task.id);
            break;
          }
          context.budget ??= gate + ' ' + value + '/' + max;
        }
      }
      if (event.tool === 'shell' && event.command) {
        const command = event.command.trim();
        if (Object.values(state.failures).some(failure => failure.command === command)) {
          const tree = treeFingerprint(workspace);
          context.loop = !!tree && !!state.failures[digest([command, tree])];
          if (context.loop && store && task) store.event(task.id, 'loop', {command});
        }
      }
      if (scopeBreach(event, state.promptText ?? null)) {
        if (env.ORKESTRA_GATE_SCOPE_CHANGE === 'ihlal') return {decision:'deny', reason:message(profile.policy?.language, 'scope_change')};
        if (store && task) store.event(task.id, 'scope_change', {command: redact(event.command ?? '')});
      }
      // Scope boundary (ADR-0365): shadow records the breach, ORKESTRA_GATE_SCOPE_SHELL=ihlal denies it.
      const violation = scopeViolation(event, task, workspace);
      if (violation) {
        // Bounded: the refusal names 3 targets, the record 8 and the command's first 240 characters.
        const {targets} = violation;
        if (env.ORKESTRA_GATE_SCOPE_SHELL === 'ihlal')
          return {decision:'deny', reason:scopeRefusal(profile.policy?.language, task, ((task?.scope ?? []).join(', ') || '∅') + ' ← '
            + (targets.length ? targets.slice(0, 3).join(', ') + (targets.length > 3 ? ' +' + (targets.length - 3) : '') : violation.reason))};
        // The record is what a person judges a false reject by (S7): the call, the targets, the scope it met.
        if (store && task) store.event(task.id, violation.gate, {tool: event.name, targets: targets.slice(0, 8),
          ...(targets.length > 8 ? {targets_more: targets.length - 8} : {}), reason: violation.reason,
          scope: task.scope ?? [], ...(event.command ? {command: clip(redact(event.command.trim()), 240)} : {})});
      }
      // ADR-0484: a new file in an indexed folder needs its knowledge record: block refuses the write, warn notes it after.
      if ((platform === 'claude-code' || platform === 'antigravity') && event.tool === 'write') {
        const refused = knowledgeGate(event, profile.policy, state);
        if (refused) return {decision:'deny', reason:refused};
      }
      // ADR-0473: a whole read of a large document in the main chat goes to a subagent instead.
      if ((platform === 'claude-code' || platform === 'antigravity') && !event.agent && event.tool === 'shell') {
        const refused = largeReadRefusal(root, event, profile.policy, state.successorDocument);
        if (refused) return {decision:'deny', reason:refused};
      }
      // Work package gate (ADR-0470): an Agent call that names a large source of the project's profile carries a narrow package.
      if ((platform === 'claude-code' || platform === 'antigravity') && !context.model && isAgentTool(event.name)) {
        const refused = agentInputRefusal(event.args, profile.policy, event.cwd, root, now);
        if (refused) return {decision:'deny', reason:message('en', 'agent_inputs', refused)};
      }
      // ADR-0476: the choice of a Claude subagent is where external work is lost; a general-purpose call
      // while a provider has quota left runs on that provider (ADR-0556). Named agents, Explore and
      // `Document:` reads (ADR-0473) keep their own path.
      const routed = platform === 'claude-code' && !event.agent && isAgentTool(event.name) ? delegateRoute(root, event.args, now) : null;
      const outcome = gate(event, context);
      const overlap = outcome.decision !== 'deny' ? writeOverlap(root, platform, event, state, profile.policy?.language, store, task, now, options) : null;
      const targets = outcome.decision !== 'deny' ? lockTargets(event) : [];
      if (targets.length) {
        context.lockedBy = writeLock(root, targets, holder, PLATFORMS[platform] + ' ' + event.session.slice(0, 8), now,
          event.tool === 'shell' ? LOCK_INFLIGHT_MS : LOCK_TTL_MS);
        if (!context.lockedBy) state.locked = true;
      }
      const final = context.lockedBy ? gate(event, context) : outcome;
      const open = final.decision !== 'deny' && final.decision !== 'ask';
      const moved = open ? backgrounded(root, project, event, state, now) : null;
      const bounded = open && event.name === 'Bash' && event.command ? boundFind(event.command) : null;
      const input = bounded ? {input: {...(moved?.input ?? event.args), command: bounded}} : routed && open ? {input: routed}
        : platform === 'claude-code' && !moved && final.decision !== 'deny' && rtkBreaks(event.command) ? {input: event.args} : {};
      return {...final, ...(overlap && final.decision !== 'deny' ? {notice: overlap} : {}), ...(moved ?? {}), ...input};
    }
    if ((event.phase === 'post' || event.phase === 'failed') && event.tool === 'shell' && event.command) {
      const command = event.command.trim();
      if (event.exitCode === undefined && platform === 'antigravity') {
        event.exitCode = antigravityExit(event.transcript, event.step);
        // Unknown yet: no receipt now (never a false green); resolved on the session's next event.
        if (event.exitCode === undefined && event.transcript && event.step !== undefined)
          state.pending = [...(state.pending ?? []), {command, step: event.step, transcript: event.transcript}];
      }
      if (event.exitCode !== undefined) finished(command, event.exitCode);
      shellEnded(root, project, event, state, now);
      // Shell-authored code (ADR-0423): a note after the write instead of a refusal before it.
      // Antigravity PostToolUse has no additionalContext field; queue the note for the next PreInvocation.
      const code = event.phase === 'post' ? shellCode(command, event.cwd) : null;
      if (code && platform === 'antigravity') {
        state.carryTurn = [state.carryTurn, message(languageOf(root, event.cwd, env), 'shell_code', code)].filter(Boolean).join('\n\n');
        return {};
      }
      return code ? {context: message(languageOf(root, event.cwd, env), 'shell_code', code)} : {};
    }
    if ((event.phase === 'post' || event.phase === 'failed') && (event.tool === 'write' || event.tool === 'delete')) {
      if (watching) progressed(treeFingerprint(workspace));
      const note = event.phase === 'post' && event.tool === 'write' ? knowledgeNote(event, state) : null;
      return note && platform === 'claude-code' ? {context: note} : {};
    }
    // Context measurement at turn end (ADR-0367); also without a store or a task, so the quality
    // ceiling can hand off such a chat at its next request (revision 3).
    const measure = () => {
      if (event.phase === 'stop') {
        // Token usage and context come from the Claude Code and Antigravity transcripts; Cursor sends
        // them in the hook input (below).
        const reader = platform === 'claude-code' ? transcriptUsage : platform === 'antigravity' ? antigravityUsage : null;
        if (reader && event.transcript && existsSync(event.transcript)) {
          const fresh = !state.offset;
          const usage = reader(event.transcript, state.offset, state.seen);
          state.offset = usage.offset; state.seen = usage.seen;
          // A successor's first read starts at its first call: the base for every handoff (ADR-0420).
          if (state.successorOf && !state.baseRecorded && fresh && usage.first) {
            noteBase(root, platform, usage.first);
            if (store && task) store.event(task.id, 'handoff_base', {context: usage.first.context});
            state.baseRecorded = true;
          }
          if (store && task && usage.tokens) store.update(task.id, 'usage', {tokens:String(usage.tokens)});
          // The transcript names the model actually answering (ADR-0366: the prompt hook knows none).
          if (store && task && usage.model && !(task.models ?? [task.model]).includes(usage.model)) store.update(task.id, 'model', {model:usage.model});
          if (usage.ttl) state.ttl = usage.ttl;
          if ('compacted' in usage) noteCompactions(root, platform, usage.compacted);
          if (usage.model) state.answering = usage.model;
          state.window = windowFor(usage.model ?? task?.model ?? state.model ?? null, options.window ?? Number(env.ORKESTRA_CONTEXT_WINDOW));
          if (usage.context !== null) state.context = usage.context;
          // ADR-0478: a first turn that wrote nothing was all reading; a write in it set `reread` already.
          if (state.successorOf && state.settled === undefined && usage.context) { state.settled = usage.context; state.reread ??= usage.context; }
          if (platform === 'claude-code') {
            const {point, exempt} = handoffPoint(root, platform, state.window, rereadOf(state, event.transcript));
            notePoint(root, event, state.context, point, exempt);
          }
        }
        state.lastAt = now;
      }
      // Cursor: preCompact gives the exact context and window; stop gives the turn's summed usage,
      // its window comes from preCompact once seen, else the model table. A share of the window
      // (`context_usage_percent`, preCompact only) is the last resort.
      if (platform === 'cursor') {
        const configured = options.window ?? Number(env.ORKESTRA_CONTEXT_WINDOW);
        const context = event.tokens ?? (event.phase === 'stop' && event.usage ? cursorContext(event.usage, event.transcript) : null);
        if (context !== null || event.ratio !== undefined) {
          // A window preCompact measured for the same model stays until the model changes.
          state.window = event.window ?? (configured > 0 ? configured : undefined)
            ?? (state.window && state.answering === event.model ? state.window : undefined) ?? windowFor(event.model);
          if (event.model) state.answering = event.model;
          state.context = context ?? Math.round(event.ratio! * state.window); state.lastAt = now;
        }
        if (event.phase === 'stop' && event.usage && store && task) store.update(task.id, 'usage', {tokens: String(
          (event.usage.input >= event.usage.read ? event.usage.input : event.usage.input + event.usage.read + event.usage.write) + event.usage.output)});
      }
    };
    if (!store || !task) {
      if (event.phase === 'stop' || event.phase === 'compact') measure();
      if (wound) {
        const handed = stopHandoff(root, store, task, event, state, workspace, options);
        if (handed) return handed;
      }
      // Compaction of a chat without a task (revision 5): the same backup document, built without a
      // task, goes back in after the summary (SessionStart `compact`), so the requests stay verbatim.
      const backupName = sessionKey(event.session) + '.compact.md';
      if (event.phase === 'compact') {
        const directory = handoffDirectory(root, platform, store);
        mkdirSync(directory, {recursive: true});
        writeFileSync(join(directory, backupName), handoffDocument({task: null, archive: '-', transcript: event.transcript, workspace}));
      }
      if (event.phase === 'start' && raw.source === 'compact') {
        const backup = recordDirectories(root, platform, store).map(directory => join(directory, backupName)).find(path => existsSync(path));
        if (backup) return {context: readFileSync(backup, 'utf8')};
      }
      return {};
    }
    if (event.phase === 'start') {
      const context = taskContext(task);
      // After compaction the backup document brings back what a summary drops: the user's requests verbatim.
      const backup = raw.source === 'compact' ? join(store.directory, 'handoffs', sessionKey(event.session) + '.compact.md') : '';
      return {context: backup && existsSync(backup) ? context + '\n\n' + readFileSync(backup, 'utf8') : context};
    }
    if (event.phase !== 'stop' && event.phase !== 'compact') return {};
    if (event.phase === 'stop') {
      if (event.message && /Önerim\s*(?:\([^)]*\))?\s*:/.test(event.message) && !/\bK-\d+/.test(event.message) && !/Ayrı konu:/.test(event.message))
        store.event(task.id, 'declaration_missing', {});
      const note = checkpointNote(workspace);
      if (note && note !== task.checkpoint) store.update(task.id, 'checkpoint', {note});
    }
    measure();
    const outcome = stopHandoff(root, store, task, event, state, workspace, options);
    return outcome ?? {};
  } finally {
    if (!options.stores) store?.close();
    save();
  }
}

// The `orkestra` terminal command (ADR-0412): only from an installed package (entry.mjs names it) and
// only in the user's own home folder; doctor reports a missing or stale one.
async function userCommand() {
  const packageRoot = process.env.ORKESTRA_PACKAGE_ROOT, home = process.env.USERPROFILE || process.env.HOME;
  if (!packageRoot || !home || process.env.ORKESTRA_COMMAND === 'off') return;
  try {
    const {commandFolder, ensureCommand} = await import('./location.mts');
    const folder = commandFolder(home);
    if (within(home, folder)) ensureCommand(packageRoot, {folder});
  } catch (error) { console.error('orkestra user command: ' + (error instanceof Error ? error.message : 'failed')); }
}
// ADR-0544: the git hook against AI names and the attribution switches, on every machine; only with the user's own folders.
async function aiGuardHere() {
  const home = process.env.USERPROFILE || process.env.HOME;
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
  if (!home || !claudeDir || !within(home, claudeDir)) return;
  try {
    const {aiGuard} = await import('./ai-izi.mts');
    // git reads its global file from HOME: the same home as the Claude folder (a test redirects USERPROFILE only).
    const result = aiGuard({home, claudeDir, packageRoot: process.env.ORKESTRA_PACKAGE_ROOT, apply: true, env: {...process.env, HOME: home}});
    for (const problem of result.problems) console.error('orkestra ai-izi: ' + problem);
  } catch (error) { console.error('orkestra ai-izi: ' + (error instanceof Error ? error.message : 'failed')); }
}
// Session setup on this machine (ADR-0506: from every Claude Code session start, plain or after a compaction;
// it ran only after a compaction since the start went through the hook server, ADR-0373).
export async function sessionSetup(cwd?: string) {
  // The settings page's desktop shortcut: made on the first session after install, refreshed when
  // the package moved, never brought back once the user deleted it. Only on the user's own desktop
  // (a run with a redirected home folder, as in tests, leaves it alone). Best effort.
  if (process.env.ORKESTRA_SHORTCUT !== 'off') {
    try {
      const {desktopFolder, ensureShortcut} = await import('./location.mts');
      const home = process.env.USERPROFILE || process.env.HOME, folder = desktopFolder();
      if (home && within(home, folder)) ensureShortcut(rootPath(), {folder});
    } catch { /* a missing desktop never blocks a session */ }
  }
  await userCommand();
  await aiGuardHere();
  // Model defaults (ADR-0403): the `defaults` profile's Claude Code models go into the user settings,
  // for the next session; only with the user's own configuration folder (tests redirect it).
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
    if (claudeDir && home && within(home, claudeDir)) syncClaudeSettings(rootPath(), claudeDir, true);
  } catch (error) { console.error('orkestra model defaults: ' + (error instanceof Error ? error.message : 'failed')); }
  // Blocked tools (ADR-0481): the default list and the user's `tools on|off` choices, on every computer.
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
    if (claudeDir && home && within(home, claudeDir)) syncBlockedTools(rootPath(), claudeDir, true);
  } catch (error) { console.error('orkestra blocked tools: ' + (error instanceof Error ? error.message : 'failed')); }
  // Project tools (ADR-0524): a server installed since the last chat is denied in this project's folders.
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
    const found = cwd ? findProject(rootPath(), cwd) : null;
    if (found && claudeDir && home && within(home, claudeDir)) syncProject(rootPath(), found.project, found.workspace, {apply: true});
  } catch (error) { console.error('orkestra project tools: ' + (error instanceof Error ? error.message : 'failed')); }
  // ADR-0501: Claude Code's own memory off; decisions and preferences live in the Orkestra ledgers.
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
    if (process.env.ORKESTRA_MEMORY !== '0' && claudeDir && home && within(home, claudeDir)) disableAutoMemory(claudeDir);
  } catch (error) { console.error('orkestra auto memory: ' + (error instanceof Error ? error.message : 'failed')); }
  // ADR-0539: prompt suggestions and computer use off; ADR-0540: `defaults.claude.FIELD on` keeps one on.
  try {
    const home = process.env.USERPROFILE || process.env.HOME;
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
    if (claudeDir && home && within(home, claudeDir)) quietClaude(claudeDir, true, loadProfile(rootPath(), 'default').policy?.claude);
  } catch (error) { console.error('orkestra quiet claude: ' + (error instanceof Error ? error.message : 'failed')); }
}
if (isMain(import.meta.url)) {
  const [platform, eventName] = process.argv.slice(2);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  let output = '';
  // Claude Code sends prompt and tool events to the persistent server (ADR-0353, ADR-0370); session
  // start makes sure it runs. A failure here only means the HTTP hooks fail closed until it is up.
  if (platform === 'claude-code' && eventName === 'SessionStart') {
    try { await (await import('./hook-server.mts')).ensure(); }
    catch (error) { console.error('orkestra hook server: ' + (error instanceof Error ? error.message : 'start failed')); }
    let cwd: string | undefined;
    try { cwd = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').cwd; } catch {}
    await sessionSetup(cwd);
  }
  // ADR-0469: the Cursor plugin has no session start hook; its prompt hook writes the command instead
  // (an unchanged file is only compared), so `/planla` can open the task from the agent's shell.
  if (platform === 'cursor' && eventName === 'beforeSubmitPrompt') { await userCommand(); await aiGuardHere(); }
  // SessionStart has no gate; it records the session model (a prompt that opens the task needs it,
  // ADR-0366) and puts an open task into the context.
  try {
    const raw = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    output = render(platform, eventName ?? raw.hook_event_name, handle(platform, eventName ?? raw.hook_event_name, raw, {open: openSuccessor}));
  } catch (error) {
    // Fail closed before a tool runs: a policy that cannot be read cannot allow anything. Other
    // events stay silent so a broken configuration never blocks prompts or the end of a turn.
    const message = error instanceof Error ? error.message : 'failed';
    console.error('orkestra hook: ' + message);
    output = render(platform, eventName ?? '', {decision:'deny',
      reason:'Orkestra hook could not evaluate policy (' + message + '); fix the configuration and retry.'});
  }
  if (output) process.stdout.write(output);
}
