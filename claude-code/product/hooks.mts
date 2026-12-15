#!/usr/bin/env node
// Platform hook entry: `node hooks.mts PLATFORM EVENT` reads the platform's hook JSON on stdin.
// Blocking gates (deletion guard, configuration guard, settings request, stage and question write
// lock, scope, working-tree write lock, loop guard, paused task, loop budget, external operation permission)
// and the task record (checkpoint, token usage, actual model, handoff) run here, so
// the model never calls a record command. A passing gate adds no text to the model's context.
// Every refusal is `deny` with a reason on all three platforms; approval comes from the user's own
// words in that turn, never from a platform `ask` dialog (not enforced by every platform).
import {closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync} from 'node:fs';
import {basename, dirname, extname, isAbsolute, join, relative, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {homedir, tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import yaml from './vendor/yaml/dist/index.js';
import {approvalWord, digest, homeRoot, identifier, limitMode, present, readText, redact, rootPath, writeText, LOCATION_FILE, PLATFORMS, Store, transaction, UNKNOWN_MODEL} from './state.mts';
import {branchMatches, findProject, loadProfile} from './policy.mts';
export {findProject};
import {AUTOMATED, calibration, compactionPoint, handoffPoint, conversation, decideHandoff, decisionWindow, noteCompactions, handoffDirectory, handoffDocument, MARKER, noteBase, successorKey, performHandoff, readRecord, remainingCalls,
  sessionKey, stateBlock, successorPrompt, writeRecord, type BaseSample, type Decision, type FoundRecord, type HandoffRecord, type Launch} from './handoff.mts';
import {desktopRequests, launchPrompt, openSuccessor, requestFile, type Open} from './successor.mts';
import {sweepInBackground} from './branch-archive.mts';
import {deliverToMain, saveTrees, takeDeliveryFailures} from './session-save.mts';
import {awaited, SENDEN} from './awaited.mts';
import {chainIds, foreignAsks, noteForeign, responseText} from './foreign-asks.mts';
import {agentInputRefusal} from './agent-inputs.mts';
import {agentResult, documentLines, largeDocuments, largeReadRules, MAX_BYTES, wholeRead} from './large-reads.mts';
import {knownSummary, noteDocument, workFolder} from './work-state.mts';
import {enforcement, findIndex, missingRecord, noteKnowledgeRead, recordFor, settlePending} from './knowledge.mts';
import {checkout, decisionBlock, decisionIndex, disableAutoMemory, importClaudeMemory, projectMemory, recordDecision} from './memory.mts';
import {message, STATE_HEADING} from './messages.mts';
import {viewableCopy, viewableMentions} from './viewable.mts';
import {describeEnvironments, needsEnvironments} from './environments.mts';
import {projectRules} from './config-sync.mts';
import {syncInBackground} from './portable.mts';
import {CONTINUE, documentHere, findRecord, isLocal, markTaken, takenKey, waitingHandoffs} from './travel.mts';
import {activeNote, fetchLive, type LiveInput, liveInBackground, snapshotNote} from './live.mts';
import {MIN_STEMS, repositoryFile, repositoryOf, stems, topicConfig, topicKeys, TOUCH_MS, withTopics} from './topics.mts';
import {cacheLifetime, noteUnpriced, profileFor, windowFor, writeUnits} from './models.mts';
import {modelRefusal, quietClaude, syncClaudeSettings, withEffort} from './model-guard.mts';
import {syncBlockedTools} from './tools.mts';
import {inheritTrust, mcpRefusal, syncProject} from './project-tools.mts';
import {delegateNote, log as logDelegate, quotaView, refreshIfStale} from './delegate.mts';
import {commandKey, LONG_MS, predicted, recordDuration} from './background.mts';
import {isMain, realPath} from './fsutil.mts';

type Bag = Record<string, any>;
export type Phase = 'pre'|'post'|'failed'|'prompt'|'stop'|'compact'|'start'|'end'|'other';
export type HookEvent = {
  platform: string; event: string; phase: Phase; tool: 'shell'|'write'|'delete'|'mcp'|'other';
  name: string; command?: string; path?: string; args?: Bag; cwd: string; session: string;
  transcript?: string; prompt?: string; exitCode?: number; repeat?: boolean; ratio?: number; title?: string;
  model?: string; step?: number; message?: string;
  // Claude Code PostToolUse: a shell command's standard output (ADR-0409).
  output?: string;
  // Claude Code: the tool call's id; a shell command sent to the background gets a task id (ADR-0465).
  toolUseId?: string; backgroundId?: string;
  // Claude Code: the calling agent's effort level and, inside a subagent, its id (ADR-0403).
  effort?: string; agent?: string;
  // Cursor (live capture 2026-11-26, ADR-0367 revision 6): preCompact carries the exact context
  // (`context_tokens`, `context_window_size`); stop and afterAgentResponse carry the turn's summed
  // model-call usage (`usage`), never a share of the window.
  tokens?: number; window?: number; usage?: {input: number; read: number; write: number; output: number};
};
// notice: a line for the user only (Claude Code `systemMessage`); it adds nothing to the model's context.
// input: the tool's arguments replaced before it runs (Claude Code `updatedInput`, ADR-0465).
// document: the handoff document `context` holds, by path (ADR-0472).
export type Outcome = {decision?: 'allow'|'deny'|'ask'; block?: boolean; reason?: string; context?: string; notice?: string; input?: Bag; document?: string;
  // ADR-0515: context that goes with the handoff document also when the document goes by path.
  late?: string};
// ADR-0472: Claude Code gives the model a hook's additionalContext over 10,000 characters only as a file path and
// a 2 KB preview (measured 04.12.2026: 9,900 characters reached the model, 10,100 did not). 64 of 77 successors
// then read that file and the handoff document both: a median 33k characters for one document.
export const HOOK_CONTEXT_CHARS = 9500;

const PHASES: Record<string, Phase> = {
  PreToolUse:'pre', PostToolUse:'post', PostToolUseFailure:'failed', UserPromptSubmit:'prompt', Stop:'stop',
  PreCompact:'compact', SessionStart:'start', SessionEnd:'end', preToolUse:'pre', beforeShellExecution:'pre', beforeMCPExecution:'pre',
  postToolUse:'post', postToolUseFailure:'failed', beforeSubmitPrompt:'prompt', stop:'stop', preCompact:'compact',
  sessionStart:'start',
  // Antigravity runs PreInvocation before every model call; the first one of a turn is the prompt event.
  PreInvocation:'prompt',
};
const SHELL = /^(bash|powershell|shell|run_command|run_shell_command|execute_command)$/i;
const WRITE = /^(write|edit|edit_file|multiedit|notebookedit|write_to_file|replace_file_content|multi_replace_file_content|write_file|replace)$/i;
const pick = (value: Bag | undefined, keys: string[]) => {
  for (const key of keys) if (typeof value?.[key] === 'string' && value[key]) return value[key] as string;
  return undefined;
};
const parseArgs = (value: unknown): Bag => {
  if (value && typeof value === 'object') return value as Bag;
  // A tool input that is no JSON object (a raw patch text) is kept as `input`, never dropped.
  if (typeof value === 'string') try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {input: value}; } catch { return {input: value}; }
  return {};
};
// Antigravity sends each argument value JSON-encoded (agy 1.5.18 live run 27.11.2026: `write_file`
// {"Path":"\"C:\\...\\notes.txt\"","Content":"\"x\""}); a quoted value is decoded once.
const unquoted = (args: Bag): Bag => Object.fromEntries(Object.entries(args).map(([key, value]) => {
  if (typeof value !== 'string' || value.length < 2 || value[0] !== '"' || !value.endsWith('"')) return [key, value];
  try { const decoded = JSON.parse(value); return [key, typeof decoded === 'string' ? decoded : value]; } catch { return [key, value]; }
}));
// Exit code from a failure text. Claude Code writes `Exit code 3`; a tool error text such as
// `exit status 2` or `exited with code 2` is read the same way; unknown failure text counts as 1.
export const exitOf = (text: unknown) => {
  const match = /exit(?:ed)?(?: with)?(?: code| status)?:?\s*(-?\d+)/i.exec(String(text ?? ''));
  return match ? Number(match[1]) : 1;
};

// One event shape for the three platforms (field names from their official hook references and the
// Antigravity live run of 2026-11-25: `toolCall`, `workspacePaths`, `lastUserInput`, `modelName`, `error`).
const whole = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
export function normalize(platform: string, event: string, raw: Bag): HookEvent {
  if (!Object.hasOwn(PLATFORMS, platform)) throw new Error('unsupported platform');
  const phase = PHASES[event] ?? 'other';
  let name = '', args: Bag = {}, cwd = '', session = '', transcript: string | undefined;
  let prompt: string | undefined, repeat = false, ratio: number | undefined, title: string | undefined;
  let model: string | undefined, step: number | undefined, message: unknown, effort: string | undefined, agent: string | undefined;
  let tokens: number | undefined, window: number | undefined, usage: HookEvent['usage'], output: string | undefined;
  let toolUseId: string | undefined, backgroundId: string | undefined;
  if (platform === 'claude-code') {
    name = String(raw.tool_name ?? ''); args = parseArgs(raw.tool_input);
    if (typeof raw.tool_response?.stdout === 'string') output = raw.tool_response.stdout;
    if (typeof raw.tool_use_id === 'string') toolUseId = raw.tool_use_id;
    if (typeof raw.tool_response?.backgroundTaskId === 'string') backgroundId = raw.tool_response.backgroundTaskId;
    cwd = raw.cwd; session = raw.session_id; transcript = raw.transcript_path; prompt = raw.prompt;
    repeat = !!raw.stop_hook_active; message = raw.last_assistant_message; title = raw.session_title; model = raw.model?.id ?? raw.model;
    const level = raw.effort?.level ?? raw.effort;
    if (typeof level === 'string' && level) effort = level;
    if (typeof raw.agent_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.agent_id)) agent = raw.agent_id;
  } else if (platform === 'cursor') {
    if (event === 'beforeShellExecution') { name = 'Shell'; args = {command: raw.command}; }
    else if (event === 'beforeMCPExecution') { name = 'MCP:' + (raw.mcp_server_name ?? '') + ':' + (raw.tool_name ?? ''); args = parseArgs(raw.tool_input); }
    else { name = String(raw.tool_name ?? ''); args = parseArgs(raw.tool_input); }
    // The IDE window sends `cwd: ""` for shell commands and its roots as `/C:/…` (live 27.11.2026);
    // the CLI sends `C:\…`. Either way the folder is the workspace root, in Windows form.
    cwd = uriDrive(raw.cwd || raw.workspace_roots?.[0]); session = raw.conversation_id; transcript = raw.transcript_path;
    prompt = raw.prompt; repeat = Number(raw.loop_count ?? 0) > 0; model = cursorModel(raw);
    if (typeof raw.context_usage_percent === 'number') ratio = raw.context_usage_percent / 100;
    tokens = whole(raw.context_tokens) || undefined; window = whole(raw.context_window_size) || undefined;
    if (whole(raw.input_tokens) !== undefined) usage = {input: raw.input_tokens, read: whole(raw.cache_read_tokens) ?? 0,
      write: whole(raw.cache_write_tokens) ?? 0, output: whole(raw.output_tokens) ?? 0};
  } else {
    name = String(raw.toolCall?.name ?? ''); args = unquoted(parseArgs(raw.toolCall?.args));
    if (typeof raw.toolCall?.id === 'string' && raw.toolCall.id) toolUseId = raw.toolCall.id;
    cwd = raw.workspacePaths?.[0] ?? raw.cwd; session = raw.conversationId; transcript = raw.transcriptPath;
    prompt = raw.lastUserInput; model = raw.modelName;
    repeat = !!raw.continuationActive;
    // agy 1.5.x sends `rootConversationId` in every hook, inside subagents too: a subagent's own conversation differs.
    if (typeof raw.rootConversationId === 'string' && raw.rootConversationId && raw.rootConversationId !== raw.conversationId
      && /^[A-Za-z0-9_-]{1,64}$/.test(String(raw.conversationId))) agent = raw.conversationId;
    message = raw.lastAssistantMessage ?? (phase === 'stop' ? antigravityLastAnswer(transcript) : undefined);
    if (Number.isSafeInteger(raw.stepIdx)) step = raw.stepIdx;
  }
  const bare = name.replace(/^MCP:/, '');
  const tool = SHELL.test(name) ? 'shell' : WRITE.test(name) ? 'write' : /^delete$/i.test(name) ? 'delete'
    : name.startsWith('mcp__') || name.startsWith('MCP:') || /^mcp_/.test(name) ? 'mcp' : 'other';
  const failed = phase === 'failed' || (phase === 'post' && platform === 'antigravity' && !!raw.error);
  return {platform, event, phase: failed ? 'failed' : phase, tool, name: bare, args,
    command: tool === 'shell' ? pick(args, ['command','CommandLine','commandLine','cmd']) : undefined,
    path: tool === 'write' || tool === 'delete' ? pick(args, ['file_path','notebook_path','path','Path','target_file','TargetFile','AbsolutePath']) : undefined,
    cwd: typeof cwd === 'string' && cwd ? cwd : process.cwd(), session: String(session ?? 'unknown'),
    transcript, prompt, repeat, ratio, title, message: typeof message === 'string' ? message : undefined, model: typeof model === 'string' && model ? model : undefined, step,
    ...(effort ? {effort} : {}), ...(agent ? {agent} : {}), ...(output ? {output} : {}),
    ...(toolUseId ? {toolUseId} : {}), ...(backgroundId ? {backgroundId} : {}),
    ...(tokens !== undefined ? {tokens} : {}), ...(window !== undefined ? {window} : {}), ...(usage ? {usage} : {}),
    // Antigravity sends an empty `error` for a command that ran and exited non-zero, so its success is
    // unknown here; `antigravityExit` reads the code from the transcript step.
    exitCode: failed ? exitOf(raw.error ?? raw.error_message) : phase === 'post' && platform !== 'antigravity' ? 0 : undefined};
}
// A drive in URI path form (`/C:/Mert/x`, `/c:/`) as a Windows path (`C:/Mert/x`).
function uriDrive(value: unknown) {
  return typeof value === 'string' ? value.replace(/^\/([a-z]:)(?=[\\/]|$)/i, (_, drive: string) => drive.toUpperCase()) : value;
}
// Cursor names the model by its slug (`composer-2.5`, `claude-opus-5-5-high`); a context choice the
// user made (`model_params` `{id: 'context', value: '300k'}`) travels as the `[context=…]` suffix
// `windowFor` reads.
// The effort travels apart too (`gemini-4-neon` + `reasoning_effort` `medium`, ADR-0543) and joins the slug.
function cursorModel(raw: Bag) {
  const named = typeof raw.model === 'string' && raw.model ? raw.model : typeof raw.model_id === 'string' ? raw.model_id : undefined;
  const model = named && withEffort(named, raw.model_params);
  const context = Array.isArray(raw.model_params) ? raw.model_params.find((item: Bag) => item?.id === 'context')?.value : undefined;
  return model && typeof context === 'string' && /^\d+(?:\.\d+)?[km]$/i.test(context) && !model.includes('[') ? `${model}[context=${context}]` : model;
}
// Cursor's stop usage sums every model call of the turn, and `input_tokens` already holds the cache
// reads (live: 14131 input with 14016 read in a one-call turn). The context the next request starts
// from is at least the mean call. Calls: one per tool-call line after the last user message, plus the
// answer (the final text line may not be written yet when stop runs). Parallel tool calls on separate
// lines count more calls and give a lower context: the safe side (no early handoff).
export function cursorContext(usage: NonNullable<HookEvent['usage']>, transcript: string | undefined) {
  const input = usage.input >= usage.read ? usage.input : usage.input + usage.read + usage.write;
  if (!(input > 0)) return null;
  let calls = 1;
  if (transcript && existsSync(transcript)) {
    const lines = readText(transcript).split('\n').filter(line => line.trim());
    for (let index = lines.length - 1; index >= 0; index--) {
      let entry: Bag; try { entry = JSON.parse(lines[index]); } catch { continue; }
      if (entry?.role === 'user') break;
      if (entry?.role === 'assistant' && Array.isArray(entry.message?.content)
        && entry.message.content.some((part: Bag) => part?.type === 'tool_use')) calls++;
    }
  }
  return Math.round(input / calls) + usage.output;
}
// Antigravity (agy 1.5.16, IDE 2.8.0): the transcript line whose `step_index` equals the hook's
// `stepIdx` carries "Command exited with code N" once the step is done. No line, no code: undefined.
export function antigravityExit(transcript: string | undefined, step: number | undefined) {
  if (!transcript || step === undefined || !existsSync(transcript)) return undefined;
  let code: number | undefined;
  for (const line of readFileSync(transcript, 'utf8').split('\n')) {
    if (!line.includes('"step_index":' + step)) continue;
    try {
      const entry = JSON.parse(line);
      const match = entry?.step_index === step && /Command exited with code (-?\d+)/.exec(String(entry.content ?? ''));
      if (match) code = Number(match[1]);
    } catch { /* partial line while the platform writes */ }
  }
  return code;
}
// Antigravity Stop sends no lastAssistantMessage; the current turn's final PLANNER_RESPONSE text is in
// the transcript's tail. Stops at USER_INPUT so an interrupted turn never reads an earlier turn's answer.
const ANSWER_TAIL = 256 * 1024;
export function antigravityLastAnswer(transcript: string | undefined): string | undefined {
  if (!transcript || !existsSync(transcript)) return undefined;
  try {
    const size = statSync(transcript).size, start = Math.max(0, size - ANSWER_TAIL), buffer = Buffer.alloc(size - start);
    const fd = openSync(transcript, 'r');
    try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
    const lines = buffer.toString('utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index];
      if (!line.includes('"PLANNER_RESPONSE"') && !line.includes('"USER_INPUT"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === 'USER_INPUT') break;
        if (entry?.type === 'PLANNER_RESPONSE' && typeof entry.content === 'string' && entry.content.trim()) return entry.content;
      } catch { /* cut by the tail window or still being written */ }
    }
  } catch { /* transcript unreadable */ }
  return undefined;
}

// ---- gates ---------------------------------------------------------------------------------
const FILE_DELETION: RegExp[] = [
  /\brm\s+(?:-[a-z]*\s+)*-[a-z]*(?:r[a-z]*f|f[a-z]*r)\b/i, /\brm\s+(?:-[a-z]+\s+)*(?:-r|-R|--recursive)\b/,
  /\bremove-item\b[^|;]*-recurse\b/i, /\b(?:rmdir|rd)\s+\/s\b/i, /\bdel\s+(?:\/[a-z]\s+)*\/s\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i, /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+branch\s+-D\b/, /\bfind\b.*\s-delete\b/i];
const SQL_DELETION: RegExp[] = [/\bdrop\s+(?:table|database|schema)\b/i, /\btruncate\s+(?:table\s+)?\w/i,
  /\bdelete\s+from\s+[\w."]+\s*(?:;|$|')/i];
export function deletion(text: string | undefined) {
  return !!text && [...FILE_DELETION, ...SQL_DELETION].some(pattern => pattern.test(text));
}
// A shell line deletes when a command it runs does (ADR-0423). Programs that only show or search
// text, and a git commit's or tag's message, are data: "TRUNCATE" in a commit message was refused
// (30.11.2026). A recursive remove whose every target is a temp or scratch folder is free. SQL text
// counts on the whole line once it runs any other program (a client may read it from a heredoc).
const DATA_PROGRAMS = new Set(['echo','printf','cat','head','tail','wc','grep','rg','ls','dir','sort','uniq','less','more',
  'select-string','write-output','write-host','get-content','get-childitem','test-path']);
const MOVES = new Set(['cd','pushd','popd','set-location','sl','chdir']);
const REMOVERS = new Set(['rm','remove-item','rmdir','rd','del','ri']);
const GIT_DATA = new Set(['commit','tag','notes','log','show','grep','status','diff']);
function scratchOnly(words: Word[], cwd: string, moved: boolean, bound: Map<string, string>) {
  const targets = words.slice(1).filter(word => word.dynamic || !word.text.startsWith('-'));
  return targets.length > 0 && targets.every(word => {
    const value = word.dynamic ? /^\$(\w+)((?:[\\/][^$`]*)?)$/.exec(word.text) : null;
    if (word.dynamic && !(value && bound.has(value[1]))) return false;
    const path = drivePath((value ? bound.get(value[1]) + value[2] : word.text).replace(/^~(?=[\\/]|$)/, () => homedir()));
    if (!isAbsolute(path) && moved) return false;
    return scratch(resolve(cwd, path));
  });
}
// A temp or scratch target: inside a git work tree only its path within the tree counts, so a
// repository that happens to live under the temp folder is no scratch (ADR-0423).
function scratch(target: string) {
  const tree = workTree(target);
  return tree ? SCRATCH.test(relative(tree, target)) : SCRATCH.test(target) || within(tmpdir(), target);
}
// One literal word: `"..."` or `'...'` without expansion, or a bare word without quotes, escapes or operators.
const LITERAL = String.raw`(?:"((?:[^"$\x60\\]|\\(?![\\"$\x60\n]))*)"|'([^']*)'|([^\s"'$\x60;&|<>(){}\\]+))`;
// Names the line binds at its start to a literal (`S="/tmp/x"; rm -rf "$S"`), before anything runs, and
// never binds or reads into again: their value is known (ADR-0454; 17 scratch removes refused, 27.11–03.12.2026).
// Stricter than `bindings`: a removal must not read a value bound later or only inside a subshell.
function literalBindings(command: string) {
  const bound = new Map<string, string>(), text = withoutBodies(command);
  const head = new RegExp(String.raw`^\s*([A-Za-z_]\w*)=${LITERAL}\s*(?:;|&&|\n)`);
  for (let at = 0, match; (match = head.exec(text.slice(at))); at += match[0].length) {
    const name = match[1], other = (pattern: string) => (text.match(new RegExp(pattern, 'g')) ?? []).length;
    if (other(String.raw`(?:^|[\s;&|(])${name}\+?=`) === 1 && !other(String.raw`(?:^|[\s;&|(])${name}(?=$|[\s;&|)])`)
      && !other(String.raw`\$\{${name}[^}]*=`)) bound.set(name, match[2] ?? match[3] ?? match[4]);
  }
  return bound;
}
// A literal absolute `cd` that opens a chain of `&&` only moves every command after it: a failed `cd`
// stops the chain, while `;`, `||`, a line break or `&` would run the rest in the old folder (ADR-0454).
function chainStart(command: string) {
  const text = withoutBodies(command);
  const match = new RegExp(String.raw`^\s*(?:cd|pushd|chdir)\s+${LITERAL}\s*&&`).exec(text);
  if (!match || /;|\|\||\n|(?:^|[^&>])&(?![&>])/.test(text.slice(match[0].length))) return null;
  const path = drivePath((match[1] ?? match[2] ?? match[3]).replace(/^~(?=[\\/]|$)/, () => homedir()));
  return isAbsolute(path) ? resolve(path) : null;
}
export function shellDeletion(command: string | undefined, cwd: string) {
  if (!command) return false;
  const {runs, code} = invoked(command);
  if (code.some(deletion)) return true;
  const bound = literalBindings(command), start = chainStart(command);
  let moved = false, opaque = false, started = false;
  for (const words of runs) {
    const text = words.map(word => word.text).join(' ');
    const program = words[0].dynamic ? '' : words[0].text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (program === 'git') {
      if (GIT_DATA.has(gitSubcommand(words) ?? '')) continue;
      if (deletion(text)) return true;
      continue;
    }
    if (DATA_PROGRAMS.has(program)) continue;
    if (MOVES.has(program)) {
      const target = words.length === 2 && !words[1].dynamic ? resolve(drivePath(words[1].text.replace(/^~(?=[\\/]|$)/, () => homedir()))) : null;
      if (start && !started && !moved && target === start) { started = true; cwd = start; } else moved = true;
      continue;
    }
    if (REMOVERS.has(program) && scratchOnly(words, cwd, moved, bound)) continue;
    if (deletion(text)) return true;
    opaque = true;
  }
  return opaque && SQL_DELETION.some(pattern => pattern.test(command));
}
// A force push rewrites remote history. Only a push the line runs counts, as in `externalAction`:
// a commit message or a grep pattern that mentions one is data (27.11.2026). Inline code and a
// dynamic program name cannot be split into words, so their text is read whole (the safe side).
const FORCE_TEXT = /\bgit\b.*\bpush\b.*(?:\s--force(?:-with-lease)?\b|\s-[a-z]*f[a-z]*\b|\s\+\S)/i;
const FORCE_WORD = /^(?:--force(?:-with-lease(?:=.*)?|-if-includes)?|-[a-zA-Z]*f[a-zA-Z]*|\+.+)$/;
export function forcePush(command: string | undefined) {
  if (!command) return false;
  const {runs, code} = invoked(command);
  // Global options before the subcommand (`git -C $r push`) are no push options (ADR-0454; 6 refused).
  return runs.some(words => gitSubcommand(words) === 'push'
      ? words.slice(gitIndex(words)! + 1).some(word => word.dynamic || FORCE_WORD.test(word.text))
      : !!words[0]?.dynamic && FORCE_TEXT.test(words.map(w => w.text).join(' ')))
    || code.some(text => FORCE_TEXT.test(text));
}
function sqlAction(sql: string): string | null {
  if (/\b(?:grant|revoke)\b|\b(?:create|alter|drop)\s+(?:role|user)\b/i.test(sql)) return 'manage_roles';
  if (/\b(?:create|alter|drop|truncate)\s+(?:table|schema|index|view|database|function|sequence)\b/i.test(sql)) return 'ddl';
  // TRUNCATE without TABLE and LOCK take ACCESS EXCLUSIVE-class locks that stall every reader (ADR-0389).
  if (/\btruncate\s+(?:only\s+)?[\w."]+|\block\s+(?:table\b|[\w."]+\s+in\s+[a-z ]+\bmode\b)/i.test(sql)) return 'ddl';
  if (/\binsert\s+into\b/i.test(sql)) return 'create';
  if (/\bupdate\s+[\w."]+\s+set\b/i.test(sql)) return 'update';
  if (/\bdelete\s+from\b/i.test(sql)) return 'delete';
  return null;
}
// Rovo tools that only read but carry no read verb (discover, executeRead, user info).
const ATLASSIAN_READ = /^(?:discover|executeread|atlassianuserinfo|getaccessibleatlassianresources|search|fetch|lookupjiraaccountid)$/i;
// External operation → profile action rule (`v11/policy.mts` ACTIONS).
export function externalAction(event: HookEvent): {service: string; action: string} | null {
  if (event.tool === 'shell' && event.command) {
    const command = event.command;
    // Only a command the line runs counts; `grep "git push"` or `echo gh pr merge` is data (27.11.2026).
    const {runs, code} = invoked(command);
    const named = (pattern: RegExp) => runs.some(words => words[0]?.dynamic && pattern.test(words.map(w => w.text).join(' ')))
      || code.some(text => pattern.test(text));
    if (runs.some(words => gitSubcommand(words) === 'push') || named(/\bgit\b.*\bpush\b/i)) return {service:'github', action:'push'};
    const listed = runs.map(ghPr).find(Boolean) ?? /\bgh\b.*\bpr\s+(create|edit|comment|close|merge)\b/i.exec(code.join('\n'))?.[1]?.toLowerCase();
    if (listed) return {service:'github', action:'pr_' + listed};
    if (/\bpsql\b/i.test(command)) { const action = sqlAction(command); if (action) return {service:'postgresql', action}; }
    return null;
  }
  if (event.tool !== 'mcp') return null;
  const name = event.name.toLowerCase();
  const jira = (text: string) => {
    if (/comment/.test(text)) return {service:'jira', action:'issue_comment'};
    if (/transition/.test(text)) return {service:'jira', action:'issue_transition'};
    if (/create/.test(text)) return {service:'jira', action:'issue_create'};
    if (/edit|update/.test(text)) return {service:'jira', action:'issue_edit'};
    return null;
  };
  // Atlassian Rovo MCP v2 runs discovered operations through executeWrite/executeDestructive; the
  // operation is an argument, not the tool name. A Jira operation takes its Jira rule; anything else
  // (Confluence, unknown, destructive) has no profile rule and is denied (fail-closed).
  const leaf = name.split(/__|:/).at(-1) ?? name;
  if (/^execute(write|destructive)$/.test(leaf) && /atlassian|rovo|jira|confluence/.test(name)) {
    const operation = String(pick(event.args, ['name']) ?? '').toLowerCase();
    if (leaf === 'executedestructive') return {service:'atlassian', action:'destructive:' + operation};
    return (/jira|issue|worklog/.test(operation) ? jira(operation) : null) ?? {service:'atlassian', action:'write:' + operation};
  }
  // A service's MCP tool that is neither a known rule nor a reader is a write without a profile rule:
  // denied (fail-closed). Live run 27.11.2026: Rovo `createConfluenceContent`, `addWorklogToJiraIssue`
  // and GitHub `create_issue`, `create_branch` passed unclassified before.
  // The reader test needs the tool name's own case (`getJiraIssue`: a verb, then a capital).
  const tool = event.name.split(/__|:/).at(-1) ?? event.name;
  const unknownWrite = (service: string) => reader(tool) || ATLASSIAN_READ.test(leaf) ? null : {service, action:'write:' + leaf};
  if (/jira/.test(name)) return reader(tool) ? null : jira(name) ?? unknownWrite('jira');
  if (/github|pull_request|pullrequest/.test(name)) {
    if (reader(tool)) return null;
    if (/merge/.test(name)) return {service:'github', action:'pr_merge'};
    if (/comment|review/.test(name)) return {service:'github', action:'pr_comment'};
    if (/create_pull_request|createpullrequest/.test(name)) return {service:'github', action:'pr_create'};
    if (/update_pull_request|updatepullrequest/.test(name)) return {service:'github', action:'pr_edit'};
    if (/push_files|create_or_update_file|delete_file/.test(name)) return {service:'github', action:'push'};
    return unknownWrite('github');
  }
  if (/atlassian|rovo|confluence/.test(name)) return unknownWrite('atlassian');
  const sql = pick(event.args, ['sql','query','statement']);
  if (sql && /sql|postgres|pg/.test(name)) { const action = sqlAction(sql); if (action) return {service:'postgresql', action}; }
  return null;
}
// A question turn ends with "?" and carries no explicit work request. A request counts only in a
// sentence that is not itself a question ("Bunu düzeltelim mi?" stays a question): an approval word,
// a Turkish "let's" form (-alım/-elim, not negative, not a think/look verb) or a write imperative.
const NOT_WORK = /^(diye|deye|bak|gör|düşün|konuş|tartış|anla|incele|bekle|sora|araştır|okuya|öğren|hesapla|kontrol)/;
const IMPERATIVES = new Set(['düzelt','ekle','kur','sil','uygula','güncelle','değiştir','başla','oluştur','kaldır','taşı',
  'düzeltin','ekleyin','uygulayın','güncelleyin','değiştirin','başlayın','oluşturun','kaldırın','fix','implement','add','update',
  'kaydet','yaz','çıkar','özetle','kaydedin','yazın','çıkarın','özetleyin','save','write']);
function workRequest(sentence: string) {
  if (approvalWord(sentence)) return true;
  const lower = sentence.toLocaleLowerCase('tr');
  if (/\b(let'?s|go ahead|do it)\b/.test(lower)) return true;
  return lower.split(/[^\p{L}]+/u).some(word => IMPERATIVES.has(word)
    || (/^\p{L}{2,}(y?alım|y?elim)$/u.test(word) && !/m[ae]y?(alım|elim)$/u.test(word) && !NOT_WORK.test(word)));
}
// A Turkish polite request is phrased as a question: an aorist or ability verb and the second-person
// question particle ("Bunu bir çıkarır mısın?", "yazabilir misiniz?"). A talk or think verb stays a
// question ("anlatır mısın?"), and so does the progressive ("yapıyor musun?"). Wrong deny, 27.11.2026.
const TALK = /^(anlat|açıkla|söyle|bil|hatırla|yorumla|değerlendir|öner|sor)/;
function politeRequest(sentence: string) {
  const words = sentence.toLocaleLowerCase('tr').split(/[^\p{L}]+/u).filter(Boolean);
  return words.some((word, at) => at > 0 && /^m[ıiuü]s[ıiuü]n([ıiuü]z)?$/u.test(word)
    && /^\p{L}{2,}([ae]bilir|[aeıiuü]?r)$/u.test(words[at - 1]) && !/yor$/u.test(words[at - 1])
    && !NOT_WORK.test(words[at - 1]) && !TALK.test(words[at - 1]));
}
const sentences = (prompt: string) => prompt.split(/(?<=[.!?\n])/).filter(part => part.trim());
export function isQuestion(prompt: unknown) {
  if (typeof prompt !== 'string' || !/\?\s*$/.test(prompt.trim())) return false;
  const parts = sentences(prompt);
  return !parts.filter(part => !/\?\s*$/.test(part.trim())).some(workRequest) && !parts.some(politeRequest);
}
// Root cause first (ADR-0381): the user's prompt reports a fault (a symptom, an error, "why").
// Stems with Turkish suffixes; "hatasız", "sorunsuz" are no report; "kök neden" is the noun "root cause".
// English words end at a word boundary: "Bugün" (today) is no "bug" (ADR-0407).
const PROBLEM = /(?<![\p{L}])(?:hata(?!s[ıi]z)|sorun(?!suz)|bozu[kl]|çalışm[ıi]yor|çalışmad[ıi]|çök|patl[aı]|takıl|olmuyor|olmad[ıi]|gelmiyor|açılmıyor|beklenmedik|(?<!kök\s+)neden|niye|(?:errors?|bugs?|fail(?:s|ed|ing|ure|ures)?|broken|crash(?:es|ed|ing)?|exceptions?|not working|doesn'?t work|why)(?![\p{L}]))/iu;
// A fault word in a hypothetical frame reports nothing (ADR-0407): "birisi sorun yaşadığında", "hata
// olursa", "sorun yaşanmaması için", "hataları önlemek", "çöktüğünde", "when the request fails",
// "error handling". A demonstrative ("bu hata olduğunda") keeps it a report about a known fault.
const OCCUR = '(?:yaşa|ol|çık|al|ver|oluş|gel|karşılaş)';
const WHEN = '(?:[dt][ıiuü]ğ[ıiuü](?:m[ıiuü]z|n[ıiuü]z|m)?n?d[ae]|[ıiuü]?nc[ae]|(?:[aeıiuü]?r|m[ae]z)?s[ae])(?![\\p{L}])';
const GENERIC = new RegExp([
  `(?<![\\p{L}])(?<!(?:^|[^\\p{L}])(?:bu|şu|o)\\s+)(?:hata|sorun)(?!y?s[ae])\\p{L}*\\s+(?:\\p{L}+\\s+)?(?:${OCCUR}\\p{L}*?(?:${WHEN}|m[ae]m[ae]s|m[ae]s[ıi]n(?![\\p{L}])|m[ae]y[ae]c[ae]k)|önle|engelle|önüne\\s+geç|kaçın|durumunda|halinde|yönetim)`,
  `(?<![\\p{L}])(?<!(?:^|[^\\p{L}])(?:bu|şu|o)\\s+)(?:çök|patla|takıl|çalışma)\\p{L}*?${WHEN}`,
  `\\b(?:when|if|whenever|in\\s+case)\\s+(?:\\S+\\s+){0,3}?(?:fails?|errors?|crash(?:es)?|breaks?)\\b`,
  `\\b(?:error|exception)[\\s-]+handling\\b|\\b(?:error|bug)[\\s-]free\\b|\\b(?:prevent|avoid|handl[ei])(?:ng)?\\s+(?:\\S+\\s+)?(?:bugs|errors|failures|crashes)\\b`,
].join('|'), 'giu');
export function problemReport(prompt: unknown) {
  return typeof prompt === 'string' && PROBLEM.test(prompt.replace(GENERIC, ' '));
}
// The lock guards the fix, not the user's notes: a turn whose request is to record or write up
// something ("Bunu hafızaya kaydedelim", "özet çıkarır mısın?") is no fault report when it asks for no
// fix, even if problems are its subject (wrong deny, 27.11.2026). A fix verb anywhere keeps the lock.
const RECORD = /(?<![\p{L}])(?:kaydet|kayded|hafıza|belgele|özetle|özet|raporla|listele|çıkar|not\s+al|yaz(?!ılım)|write\s+(?:up|down)|save|record|note\s+down|remember)/iu;
const FIX = /(?<![\p{L}])(?:düzelt|çöz|onar|gider|değiştir|güncelle|uygula|kaldır|sil|fix|repair|patch|resolve|change)/iu;
export function diagnosisTurn(prompt: unknown) {
  if (!problemReport(prompt)) return false;
  const text = prompt as string;
  if (FIX.test(text)) return true;
  return !sentences(text).some(part => RECORD.test(part) && (workRequest(part) || politeRequest(part)));
}
// The user explicitly asks for a settings change in this turn.
export function settingsRequest(prompt: unknown) {
  return typeof prompt === 'string' && /(^|[^\p{L}])(ayar|settings?|profil|izin|configur|yapılandır|workspace|proje\s+klasör)/iu.test(prompt);
}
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
const SETTINGS_WORD = /^settings-(?:set|import|location|ui)$/i;
const SETTINGS_TEXT = /\bsettings-(?:set|import|location|ui)\b(?![.\w-])|\bmcp\W{1,4}(?:enable|disable)\b|\bworkspace\W{1,4}set\b/i;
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
// so does a pipe open (`open(F, "|cmd")`).
const RUNNER = /\b(?:subprocess|child_process|execa|pty|commands|system|popen|\w*spawn\w*|\w*exec\w*|eval|compile|Function|require|__import__|importlib|runpy|Deno|Bun|shell_exec|passthru|proc_open|pcntl_\w+|qx|Process|Start-Process|Invoke-Expression|iex|Invoke-Command|startfile|getattr|setattr|__builtins__|builtins|globals|locals|vars|__dict__|__class__|__subclasses__|breakpoint|modules|constructor|globalThis|module|Reflect|Kernel|send|public_send|Open3|ctypes)\b|\bglobal\s*[.[]|\bprocess\s*(?:\[|\.\s*(?!(?:argv|env|stdout|stderr|exit|exitCode|cwd|platform)\b)\w)|%x|\bimport\s*\(|\bimport\b[^\n;]*\bfrom\s*\x01|^\s*import\s*\x01|[`$]/m;
const SAFE_MODULES = /^(?:re|json|sys|pathlib|textwrap|difflib|collections|itertools|functools|datetime|time|math|string|glob|fnmatch|codecs|io|unicodedata|hashlib|base64|typing|dataclasses|enum|statistics|random|copy|pprint|csv)$/;
const inert = (code: string) => {
  const text = literals(code.replace(/("""|''')[\s\S]*?\1/g, "''"), false).text;
  if (RUNNER.test(text) || /\bopen\b/.test(code) && /["']\s*\||\|\s*["']/.test(code)) return false;
  for (const match of text.matchAll(/(?:^|[;\n])\s*(?:from\s+([\w.]+)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/g))
    if ((match[1] ?? match[2]).split(',').some(name => !SAFE_MODULES.test(name.trim().split('.')[0]))) return false;
  return true;
};
function cliCommand(command: string, word: RegExp, text: RegExp, mcp = false) {
  const {runs, code, programs} = invoked(command);
  return runs.some(words => {
    if (words[0]?.dynamic) return text.test(words.map(w => w.text).join(' '));
    const at = words.findIndex((item, index) => !item.dynamic && (word.test(item.text)
      || mcp && /^mcp$/i.test(item.text) && /^(?:enable|disable)$/i.test(words[index + 1]?.text ?? '')
      || mcp && /^workspace$/i.test(item.text) && /^set$/i.test(words[index + 1]?.text ?? '')));
    return at > 0 && words.slice(0, at).some(item => item.dynamic || CLI_NAME.test(item.text.replace(/^.*[\\/]/, '')));
  }) || code.some(item => text.test(item) && !(programs.includes(item) && inert(item)));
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
function configWrite(command: string, cwd: string, root: string | undefined) {
  if (!root) return CONFIG_FILE.test(command) && SHELL_WRITE.test(command);
  const candidate = shellTargets(command, cwd);
  if (!candidate) return false;
  const paths = guarded(root);
  const hits = (target: string) => paths.some(path => within(path, target)) && !delegateWork(root, target)
    || /^(?:orchestrator|device)\.yaml$/i.test(basename(target)) && !scratch(target);
  if (candidate.targets.some(hits)) return true;
  const {runs, code} = invoked(command);
  const named = CONFIG_FILE.test([withoutBodies(command), ...code, ...runs.map(words => words.map(w => w.text).join(' '))].join('\n'));
  // `%LOCALAPPDATA%` (cmd) is a literal to the reader, so its target lands in the wrong folder.
  if (named && candidate.targets.some(target => /%\w+%/.test(target))) return true;
  const values = bindings(command);
  return candidate.open.some(({text, directory}) => {
    // A bare name the line never assigns is a code variable (`def w(p): open(p, 'w')`), no file named `p`.
    if (text !== null && /^[A-Za-z_]\w*$/.test(text) && !values.has(text.toLowerCase())) return named;
    let path = text === null ? null : expand(text, values);
    if (path === null) return named;
    path = drivePath(path.replace(/^~(?=[\\/]|$)/, () => homedir()));
    if (!isAbsolute(path) && directory === null) return CONFIG_FILE.test(path) || named;
    const target = resolve(directory ?? cwd, path);
    return hits(target) || CONFIG_FILE.test(path) && !scratch(target) && !delegateWork(root, target);
  });
}
// Literal assignments on a command line, shell (`W=/x`, `export W="x"`), PowerShell (`$f = "x"`) and
// inline code (`p = 'x'`). A name assigned twice, by an expression, by a compound operator or by a loop,
// `with ... as`, `read` has no value.
function bindings(command: string) {
  const values = new Map<string, string | null>();
  for (const match of command.matchAll(/\b(?:for(?:each)?\s*\(?\s*\$?|as\s+|read\s+(?:-\w+\s+)*)([A-Za-z_]\w*)/gi))
    values.set(match[1].toLowerCase(), null);
  const pattern = /(?:^|[\s;&|(])\$?(env:)?([A-Za-z_]\w*)(\s*)([+\-*/.|&?:]?)=(?![=~])(\s*)/gi;
  for (let match; (match = pattern.exec(command));) {
    const rest = command.slice(pattern.lastIndex);
    const quoted = /^(?:"([^"]*)"|'([^']*)')(?=[\s;&|),]|$)/.exec(rest);
    const bare = !match[3] && !match[5] ? /^[^\s;&|'"`()]+(?=[\s;&|)]|$)/.exec(rest) : null;
    // An unquoted index or attribute is code, no path: `p=sys.argv[1]` was the path `sys.argv[1]`, so
    // `python -c "p=sys.argv[1];open(p,'w')" ~/.orkestra/config/device.yaml` passed (ADR-0461).
    const code = bare && /[[\]]|^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(bare[0]);
    const value = match[4] || code ? null : quoted ? quoted[1] ?? quoted[2] : bare ? bare[0] : null;
    const name = (match[1] ?? '').toLowerCase() + match[2].toLowerCase();
    values.set(name, values.has(name) && values.get(name) !== value ? null : value);
  }
  return values;
}
// A target's text with its variables replaced; null when one has no known value (or a substitution remains).
function expand(text: string, values: Map<string, string | null>, depth = 0): string | null {
  if (depth > 4) return null;
  const bare = /^[A-Za-z_]\w*$/.test(text) ? values.get(text.toLowerCase()) : undefined;
  if (bare !== undefined) return bare === null ? null : expand(bare, values, depth + 1);
  let unknown = false;
  // A date stamp whose format holds no separator stays inside its file name (`"$p.bak_$(Get-Date -Format yyyyMMdd)"`).
  const out = text.replace(/\$\((?:Get-Date\s+-Format|date\s+\+)\s*(['"]?)[\w.:%-]*\1\s*\)/gi, '0')
    .replace(/\$\{([A-Za-z_]\w*)\}|\$(env:)?([A-Za-z_]\w*)(?!:)/gi, (_, braced, env, plain) => {
    const name = (braced ?? plain).toLowerCase(), key = env ? 'env:' + name : name;
    // The temp and home folders the shell gives every command, unless the line assigns the name
    // (`cat > "$TEMP/x.mts"` was refused, ADR-0461).
    const value = values.has(key) ? values.get(key)
      : /^(?:temp|tmp|tmpdir)$/.test(name) ? tmpdir() : /^(?:home|userprofile)$/.test(name) ? homedir() : undefined;
    const inner = value == null ? null : expand(value, values, depth + 1);
    if (inner === null) unknown = true;
    return inner ?? '';
  });
  return unknown || /[$`\x01]|%\w+%/.test(out) ? null : out;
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
const writes = (event: HookEvent) => event.tool === 'write' || event.tool === 'delete'
  || (event.tool === 'shell' && /\bgit\s+commit\b/i.test(event.command ?? ''));
function within(parent: string, child: string): boolean {
  const difference = relative(resolve(parent).toLowerCase(), resolve(child).toLowerCase());
  if (difference === '' || (!difference.startsWith('..') && !isAbsolute(difference))) return true;
  const [p, c] = [realPath(parent), realPath(child)];   // the same folder through a symlink (ADR-0507)
  return (p !== resolve(parent) || c !== resolve(child)) && within(p, c);
}
function inScope(event: HookEvent, scope: string[], workspace: string) {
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

// ---- scope boundary (ADR-0365 S1, S2) ------------------------------------------------------------
// Write candidates the file-tool gate does not see: shell writers, patch tools, MCP file writes and
// unknown tools with a path argument. Targets are absolute paths; `unresolved` marks a write whose
// target cannot be placed (variable, subshell, missing argument), which counts as a breach.
// `open` keeps each target that could not be placed: its text (a variable, `~/x`; null when none) and the
// folder then current (null when unknown).
type Candidate = {targets: string[]; unresolved: boolean; open: {text: string | null; directory: string | null}[]};
type Word = {text: string; dynamic: boolean};
// `piped`: the command's stdin is a pipe or an input redirection, not a heredoc.
type Segment = {words: Word[]; redirects: (Word | null)[]; group?: '(' | ')'; piped?: boolean};
const NULL_DEVICE = /^(?:\/dev\/null|nul|\$null)$/i;
// Heredoc bodies and PowerShell here-strings are data for the command, not commands.
// `bodies` collects them for a program that reads its code from stdin (`python - <<EOF`); `expanding`
// collects those the shell still expands (`<<EOF` unquoted, `@"..."@`), whose substitutions run (ADR-0454).
function withoutBodies(command: string, bodies?: string[], expanding?: string[]) {
  // A here-string reaches a program through a pipe (`$py = @'...'@; $py | python -`), so it is a body too.
  const text = command.replace(/@(['"])\r?\n([\s\S]*?)\r?\n\1@/g, (_, quote: string, body: string) => {
    bodies?.push(body);
    if (quote === '"') expanding?.push(body);
    return "''";
  });
  const lines = text.split(/\r?\n/), kept: string[] = [];
  let pending: {word: string; dash: boolean; quoted: boolean}[] = [], body: string[] = [];
  for (const line of lines) {
    if (pending.length) {
      const head = pending[0];
      if ((head.dash ? line.trim() : line) === head.word) {
        pending.shift(); bodies?.push(body.join('\n'));
        if (!head.quoted) expanding?.push(body.join('\n'));
        body = [];
      }
      else body.push(line);
      continue;
    }
    kept.push(line);
    // Only a `<<` outside quotes opens a heredoc (`echo "<<EOF"` is text).
    let quote = '';
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (quote) { if (char === quote) quote = ''; else if (char === '\\' && quote === '"') index++; continue; }
      if (char === "'" || char === '"') { quote = char; continue; }
      if (char !== '<' || line[index + 1] !== '<' || line[index - 1] === '<' || line[index + 2] === '<') continue;
      const match = /^<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/.exec(line.slice(index));
      if (match) { pending.push({word: match[3], dash: match[1] === '-', quoted: !!match[2]}); index += match[0].length - 1; }
    }
  }
  return kept.join('\n');
}
// A small shell reader: words with their quoting, command separators and output redirections.
// `text` comes without heredoc bodies (`withoutBodies`).
function segments(text: string): Segment[] {
  const result: Segment[] = [];
  let segment: Segment = {words: [], redirects: []};
  let word: Word | null = null, redirect = false, input = false;
  const finish = () => {
    if (!word) return;
    if (redirect) segment.redirects.push(word);
    else if (!input) segment.words.push(word);
    word = null; redirect = false; input = false;
  };
  const split = () => {
    finish();
    if (redirect) segment.redirects.push(null);
    redirect = false; input = false;
    if (segment.words.length || segment.redirects.length) result.push(segment);
    segment = {words: [], redirects: []};
  };
  const append = (chunk: string, dynamic = false) => {
    word ??= {text: '', dynamic: false};
    word.text += chunk; word.dynamic ||= dynamic;
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      const stop = end < 0 ? text.length : end;
      append(text.slice(index + 1, stop)); index = stop; continue;
    }
    if (char === '"') {
      // Bash escapes `\"` and `\\`, PowerShell escapes with a backtick and keeps `\` literal. Read
      // with the bash escapes first; a string that then never closes is a PowerShell one.
      const read = (bash: boolean) => {
        let chunk = '', dynamic = false, at = index + 1;
        for (; at < text.length && text[at] !== '"'; at++) {
          if (bash && text[at] === '\\' && (text[at + 1] === '"' || text[at + 1] === '\\')) { chunk += text[++at]; continue; }
          if (text[at] === '`' && text[at + 1] !== undefined) { chunk += text[++at]; dynamic ||= !'"`$'.includes(text[at]); continue; }
          if (text[at] === '$') dynamic = true;
          chunk += text[at];
        }
        return {chunk, dynamic, at};
      };
      let quoted = read(true);
      if (quoted.at >= text.length) { const plain = read(false); if (plain.at < text.length) quoted = plain; }
      append(quoted.chunk, quoted.dynamic); index = quoted.at; continue;
    }
    // A PowerShell backtick before a quote outside a string escapes it.
    if (char === '`' && (text[index + 1] === '"' || text[index + 1] === "'")) { append(text[++index]); continue; }
    if (char === '$' && text[index + 1] === '(') {
      let depth = 0, at = index + 1;
      for (; at < text.length; at++) { if (text[at] === '(') depth++; else if (text[at] === ')' && --depth === 0) break; }
      append(text.slice(index, at + 1), true); index = at; continue;
    }
    // PowerShell's null variable is a fixed name, not a value: `2>$null` is the null device.
    if (char === '$' && /^\$null(?![\w:])/i.test(text.slice(index))) { append(text.slice(index, index + 5)); index += 4; continue; }
    if (char === '$' || char === '`') { append(char, true); continue; }
    // A comment runs to the line end; `#` inside a word is text.
    if (char === '#' && !word) { while (index + 1 < text.length && text[index + 1] !== '\n') index++; continue; }
    // Bash escapes: `\ ` keeps a space in the word, `\` before a line break continues the line.
    if (char === '\\' && text[index + 1] === '\n') { index++; continue; }
    if (char === '\\' && (text[index + 1] === ' ' || text[index + 1] === '\t')) { append(text[++index]); continue; }
    if (/\s/.test(char) && char !== '\n') { finish(); continue; }
    if (char === '\n' || char === ';' || char === '|' || char === '{' || char === '}') {
      split();
      if (char === '|' && text[index + 1] !== '|' && text[index - 1] !== '|') segment.piped = true;
      continue;
    }
    // A subshell: a marker segment opens and closes it, so its `cd` does not leak out.
    if (char === '(' || char === ')') { split(); result.push({words: [], redirects: [], group: char}); continue; }
    if (char === '&') {
      if (text[index + 1] === '>') { finish(); redirect = true; index += text[index + 2] === '>' ? 2 : 1; continue; }
      split(); continue;
    }
    // PowerShell `*>` and `*>>` redirect every stream.
    if (char === '*' && !word && text[index + 1] === '>') continue;
    if (char === '>') {
      if (text[index + 1] === '=') { append('>='); index++; continue; }
      if (word && /^\d$/.test(word.text) && !word.dynamic) word = null;
      finish();
      if (text[index + 1] === '>' || text[index + 1] === '|') index++;
      if (text[index + 1] === '&') {
        index++;
        while (/[\d-]/.test(text[index + 1] ?? '')) index++;
        continue;
      }
      redirect = true; continue;
    }
    if (char === '<') {
      finish();
      let count = 1;
      while (text[index + 1] === '<') { index++; count++; }
      // `< file` and a here-string `<<< "$code"` feed stdin; `<<` is a heredoc, `<(...)` an argument.
      if (count === 3 || count === 1 && text[index + 1] !== '(') segment.piped = true;
      input = true; continue;
    }
    append(char);
  }
  split();
  return result;
}
const SWITCH = /^--?[A-Za-z]/;
const PS_VALUES = new Set(['value','itemtype','encoding','destination','path','literalpath','filepath','name','include',
  'exclude','filter','newname','width','erroraction','stream','delimiter','target','credential','variable','outfile','uri','destinationpath','method','body','headers','contenttype']);
const PS_ALIASES: Record<string, string> = {ni:'new-item', ri:'remove-item', cpi:'copy-item', mi:'move-item', rni:'rename-item',
  ren:'rename-item', ac:'add-content', iwr:'invoke-webrequest', irm:'invoke-restmethod'};
function powershellArgs(words: Word[]) {
  const named: Record<string, Word> = {}, positional: Word[] = [];
  for (let index = 0; index < words.length; index++) {
    const item = words[index];
    if (!item.dynamic && /^-[A-Za-z]/.test(item.text)) {
      const [name, inline] = item.text.slice(1).toLowerCase().split(/:(.*)/s);
      if (inline !== undefined) named[name] = {text: inline, dynamic: item.dynamic};
      else if (PS_VALUES.has(name) && index + 1 < words.length) named[name] = words[++index];
      continue;
    }
    positional.push(item);
  }
  return {named, positional};
}
// Targets a single command writes, as words; `null` in the list marks a missing target.
// Words before the command itself: shell keywords, wrappers that run the next word, their switches.
const PREFIX = new Set(['then','do','else','elif','if','while','until','!','time','exec','command','builtin','nohup','env','sudo','doas','nice','ionice','stdbuf','timeout']);
// The command a segment runs, for every reader of a segment (ADR-0458): before, only writerTargets skipped
// these words, so `do python -c "open(...,'w')"` and `sudo node -e ...` hid their code from the
// configuration gate. `fed`: xargs runs the command with words from its input.
function commandStart(words: Word[]): {words: Word[]; fed: boolean} {
  let fed = false;
  for (;;) {
    const first = words[0];
    if (!first) break;
    // `VAR=x cmd` (bash) and `$x = cmd` (PowerShell) assign; the command follows.
    if (!first.dynamic && /^\w+=/.test(first.text)) { words = words.slice(1); continue; }
    if (/^\$[\w:]+$/.test(first.text) && words[1]?.text === '=') { words = words.slice(2); continue; }
    if (/^\$[\w:]+=$/.test(first.text)) { words = words.slice(1); continue; }
    const lower = first.text.toLowerCase();
    if (!first.dynamic && (PREFIX.has(lower) || lower === 'xargs')) {
      fed ||= lower === 'xargs';
      words = words.slice(1);
      // The wrapper's own switches and their values (`sudo -u me`, `nice -n 5`, `timeout 10`).
      while (words[0] && !words[0].dynamic && (/^-/.test(words[0].text) || /^\d+[smhd]?$/.test(words[0].text))) {
        const option = words[0].text;
        words = words.slice(1);
        if (/^-[unCgpIsLPEdaf]$/.test(option) && words[0] && !(lower === 'xargs' && option === '-0')) words = words.slice(1);
      }
      continue;
    }
    break;
  }
  return {words, fed};
}
function writerTargets(words: Word[]): (Word | null)[] | null {
  const start = commandStart(words), fed = start.fed;
  words = start.words;
  if (!words[0] || words[0].dynamic) return null;
  // xargs hands the writer targets from its input: they cannot be placed.
  if (fed) { const found = writerTargets(words); return found && found.map(() => null); }
  const head = words[0].text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
  const name = PS_ALIASES[head] ?? head;
  const rest = words.slice(1);
  // Operands: switches (`-f`, `--force`, `/q`) are dropped; after `--` every word is an operand.
  const plain = (list: Word[]) => {
    const end = list.findIndex(item => !item.dynamic && item.text === '--');
    const before = end < 0 ? list : list.slice(0, end), after = end < 0 ? [] : list.slice(end + 1);
    return [...before.filter(item => item.dynamic || !(SWITCH.test(item.text) || /^\/[a-z]$/i.test(item.text))), ...after];
  };
  const all = (list: Word[]) => list.length ? list : [null];
  switch (name) {
    case 'sed': {
      if (!rest.some(item => !item.dynamic && (/^-[A-Za-z]*i/.test(item.text) || item.text === '--in-place' || item.text.startsWith('--in-place=')))) return null;
      const files: Word[] = [];
      let script = rest.some(item => /^(?:-[A-Za-z]*[ef]|--expression|--file)$/.test(item.text));
      for (let index = 0; index < rest.length; index++) {
        const item = rest[index];
        if (!item.dynamic && /^(?:-[A-Za-z]*[ef]|--expression|--file)$/.test(item.text)) { index++; continue; }
        if (!item.dynamic && item.text.startsWith('-')) continue;
        if (!script) { script = true; continue; }
        files.push(item);
      }
      return all(files);
    }
    case 'tee': return plain(rest);
    case 'cp': case 'copy': case 'mv': case 'move': {
      // `-t DIR` / `--target-directory=DIR` names the destination; every operand is then a source.
      let target: Word | null | undefined, operands: Word[] = [];
      for (let index = 0; index < rest.length; index++) {
        const item = rest[index], text = item.dynamic ? '' : item.text;
        if (text === '-t' || text === '--target-directory') { target = rest[++index] ?? null; continue; }
        const inline = /^(?:--target-directory=|-t)(.+)$/.exec(text);
        if (inline && !text.startsWith('--') || text.startsWith('--target-directory=')) { target = {text: inline![1], dynamic: false}; continue; }
        operands.push(item);
      }
      operands = plain(operands);
      const moves = name === 'mv' || name === 'move';
      if (target !== undefined) return moves ? [...operands, target] : [target];
      return operands.length >= 2 ? (moves ? operands : [operands.at(-1)!]) : [null];
    }
    case 'tee-object': {
      const {named, positional} = powershellArgs(rest);
      if (named.variable) return null;
      return [named.filepath ?? named.literalpath ?? named.path ?? positional[0] ?? null];
    }
    case 'rm': case 'del': case 'erase': case 'unlink': case 'rmdir': case 'rd': case 'touch': case 'mkdir': case 'md':
      return all(plain(rest));
    case 'git': {
      const sub = rest[0]?.text.toLowerCase(), args = rest.slice(1);
      if (sub === 'mv' || sub === 'rm') return all(plain(args));
      // `checkout -- FILE` rewrites files (a branch switch is no file write here); `restore` rewrites
      // the working tree unless it only touches the index.
      if (sub === 'checkout') { const end = args.findIndex(item => item.text === '--'); return end < 0 ? null : all(args.slice(end + 1)); }
      if (sub === 'restore') {
        const flags = args.filter(item => !item.dynamic).map(item => item.text);
        if (flags.some(text => /^(?:-S|--staged)$/.test(text)) && !flags.some(text => /^(?:-W|--worktree)$/.test(text))) return null;
        const files: Word[] = [];
        for (let index = 0; index < args.length; index++) {
          if (/^(?:-s|--source)$/.test(args[index].text)) { index++; continue; }
          if (!args[index].dynamic && args[index].text.startsWith('-') && args[index].text !== '--') continue;
          if (args[index].text !== '--') files.push(args[index]);
        }
        return all(files);
      }
      return null;
    }
    // `perl -i` / `ruby -i` edit in place like `sed -i`.
    case 'perl': case 'ruby': {
      if (!rest.some(item => !item.dynamic && /^-[A-Za-z]*i/.test(item.text))) return null;
      const files: Word[] = [];
      let script = rest.some(item => /^-[A-Za-z]*e$/.test(item.text));
      for (let index = 0; index < rest.length; index++) {
        const item = rest[index];
        if (!item.dynamic && /^-[A-Za-z]*e$/.test(item.text)) { index++; continue; }
        if (!item.dynamic && item.text.startsWith('-')) continue;
        if (!script) { script = true; continue; }
        files.push(item);
      }
      return all(files);
    }
    case 'ln': case 'install': { const list = plain(rest); return list.length >= 2 ? [list.at(-1)!] : [null]; }
    case 'truncate': {
      const files: Word[] = [];
      for (let index = 0; index < rest.length; index++) {
        if (/^(?:-s|--size|-r|--reference)$/.test(rest[index].text)) { index++; continue; }
        if (!SWITCH.test(rest[index].text) || rest[index].dynamic) files.push(rest[index]);
      }
      return all(files);
    }
    case 'dd': { const out = rest.find(item => item.text.startsWith('of=')); return out ? [{...out, text: out.text.slice(3)}] : null; }
    case 'xcopy': case 'robocopy': {
      const list = rest.filter(item => item.dynamic || !/^\/[A-Za-z]+(?::\S*)?$/.test(item.text));
      return [list[1] ?? null];
    }
    case 'curl': case 'wget': {
      for (let index = 0; index < rest.length; index++) {
        const text = rest[index].dynamic ? '' : rest[index].text;
        if (name === 'curl' ? /^(?:-o|--output)$/.test(text) : /^(?:-O|--output-document)$/.test(text)) {
          const out = rest[index + 1] ?? null;
          return out && out.text === '-' ? null : [out];
        }
        const inline = name === 'curl' ? /^--output=(.+)$/.exec(text) : /^(?:--output-document=|-O)(.+)$/.exec(text);
        if (inline) return inline[1] === '-' ? null : [{text: inline[1], dynamic: false}];
      }
      // `curl -O` and plain `wget` name the file after the URL, in the working directory.
      return name === 'wget' || rest.some(item => /^(?:-O|--remote-name|-[A-Za-z]*O)$/.test(item.text)) ? [{text: '.', dynamic: false}] : null;
    }
    case 'invoke-webrequest': case 'invoke-restmethod': {
      const {named} = powershellArgs(rest);
      return named.outfile ? [named.outfile] : null;
    }
    case 'tar': {
      const words = rest.filter(item => !item.dynamic).map(item => item.text);
      const cluster = /^-?[A-Za-z]+$/.test(words[0] ?? '') && !words[0].startsWith('--') ? words[0] : '';
      const has = (letter: string, long: string) => cluster.includes(letter) || words.includes(long)
        || words.some(text => new RegExp('^-[A-Za-z]*' + letter + '[A-Za-z]*$').test(text));
      if (has('x', '--extract') || words.includes('--get')) {
        const at = rest.findIndex(item => item.text === '-C' || item.text === '--directory');
        const inline = rest.find(item => item.text.startsWith('--directory='));
        if (inline) return [{...inline, text: inline.text.slice(12)}];
        return [at < 0 ? {text: '.', dynamic: false} : rest[at + 1] ?? null];
      }
      if (has('c', '--create') || has('r', '--append') || has('u', '--update')) {
        const at = rest.findIndex(item => /^(?:-[A-Za-z]*f|--file)$/.test(item.text) || item === rest[0] && cluster.includes('f'));
        const inline = rest.find(item => item.text.startsWith('--file='));
        if (inline) return [{...inline, text: inline.text.slice(7)}];
        return at < 0 ? [null] : [rest[at + 1] ?? null];
      }
      return null;
    }
    case 'unzip': {
      if (rest.some(item => /^-[A-Za-z]*[lvtZ]$/.test(item.text))) return null;
      const at = rest.findIndex(item => item.text === '-d');
      return [at < 0 ? {text: '.', dynamic: false} : rest[at + 1] ?? null];
    }
    case 'expand-archive': {
      const {named} = powershellArgs(rest);
      return [named.destinationpath ?? {text: '.', dynamic: false}];
    }
    case 'compress-archive': {
      const {named, positional} = powershellArgs(rest);
      return [named.destinationpath ?? positional[1] ?? null];
    }
    case 'set-content': case 'add-content': case 'clear-content': case 'out-file': case 'export-csv': case 'export-clixml': case 'start-transcript': {
      const {named, positional} = powershellArgs(rest);
      return [named.path ?? named.literalpath ?? named.filepath ?? positional[0] ?? null];
    }
    case 'new-item': {
      const {named, positional} = powershellArgs(rest);
      const path = named.path ?? positional[0], leaf = named.name;
      if (!path && !leaf) return [null];
      if (!leaf) return [path!];
      return [{text: join(path?.text ?? '.', leaf.text), dynamic: !!path?.dynamic || leaf.dynamic}];
    }
    case 'remove-item': {
      const {named, positional} = powershellArgs(rest);
      return all(named.path ? [named.path] : named.literalpath ? [named.literalpath] : positional);
    }
    case 'copy-item': {
      const {named, positional} = powershellArgs(rest);
      return [named.destination ?? positional[1] ?? null];
    }
    case 'move-item': {
      const {named, positional} = powershellArgs(rest);
      return [named.path ?? named.literalpath ?? positional[0] ?? null, named.destination ?? positional[1] ?? null];
    }
    case 'rename-item': {
      const {named, positional} = powershellArgs(rest);
      const path = named.path ?? named.literalpath ?? positional[0], next = named.newname ?? positional[1];
      if (!path || !next) return [null];
      return [path, {text: join(path.text, '..', next.text), dynamic: path.dynamic || next.dynamic}];
    }
  }
  return null;
}
// Git Bash and Cygwin spell a Windows drive as `/c/...` or `/cygdrive/c/...`.
function drivePath(text: string) {
  if (process.platform !== 'win32') return text;
  const match = /^\/(?:cygdrive\/)?([a-z])(\/.*)?$/i.exec(text);
  return match ? match[1].toUpperCase() + ':' + (match[2] ?? '/') : text;
}
// A command another shell runs: `cmd /c X`, `bash -c X`, `powershell -Command X`. `undefined`: no
// nested command; `null`: one that cannot be read (`-EncodedCommand`).
function nestedCommand(words: Word[]): string | null | undefined {
  const head = words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
  const rest = words.slice(1), text = (list: Word[]) => list.map(item => item.text).join(' ');
  if (head === 'cmd') {
    const at = rest.findIndex(item => /^\/[ck]$/i.test(item.text));
    return at < 0 ? undefined : text(rest.slice(at + 1));
  }
  if (head && /^(?:bash|sh|zsh|dash|ksh|ash)$/.test(head)) {
    const at = rest.findIndex(item => /^-[a-z]*c[a-z]*$/.test(item.text));
    return at < 0 || !rest[at + 1] ? undefined : rest[at + 1].text;
  }
  if (head === 'powershell' || head === 'pwsh') {
    if (rest.some(item => /^-(?:e|ec|enc\w*)$/i.test(item.text))) return null;
    const at = rest.findIndex(item => /^-c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?$/i.test(item.text));
    return at < 0 ? undefined : text(rest.slice(at + 1));
  }
  return undefined;
}
// Bodies of `$(...)` and backtick substitutions (outside single quotes): commands that run too.
// Claude Code's PowerShell tool runs PowerShell, where a backtick escapes the next character and never runs
// a command: `"a`n" + $h + "`n"` read as bash held the command `n" + $h + "` (ADR-0461). Other shell tools
// keep the bash reading. Set for one hook call by `dialect`.
let powershell = false;
function dialect<T>(tool: unknown, run: () => T): T {
  const before = powershell;
  powershell = /^powershell$/i.test(String(tool ?? ''));
  try { return run(); } finally { powershell = before; }
}
function substitutions(command: string) {
  const found: string[] = [];
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "'") { const end = command.indexOf("'", index + 1); if (end < 0) break; index = end; continue; }
    if (char === '$' && command[index + 1] === '(') {
      let depth = 0, at = index + 1;
      for (; at < command.length; at++) { if (command[at] === '(') depth++; else if (command[at] === ')' && --depth === 0) break; }
      found.push(command.slice(index + 2, at)); index = at; continue;
    }
    if (char === '`' && !powershell) {
      const end = command.indexOf('`', index + 1), line = command.indexOf('\n', index + 1);
      if (end > index + 1 && (line < 0 || end < line) && !/^["'nrt0abfv]$/.test(command.slice(index + 1, end))) {
        found.push(command.slice(index + 1, end)); index = end;
      }
    }
  }
  return found;
}
// ---- write calls inside program text (inline `-c`/`-e` code, PowerShell .NET calls) ------------------
// String literals are cut out first (`\x01N\x01`), so a call spelled inside a string is data, and an
// argument that is exactly one literal is a placeable path. A literal is dynamic when it interpolates
// (`"$x"`, `` `${x}` ``, `f'...'`).
function literals(code: string, templates: boolean) {
  const found: Word[] = [];
  let text = '';
  for (let index = 0; index < code.length; index++) {
    const quote = code[index];
    if (quote !== "'" && quote !== '"' && !(templates && quote === '`')) { text += quote; continue; }
    let value = '', at = index + 1;
    for (; at < code.length && code[at] !== quote; at++) {
      if (code[at] === '\\' && (code[at + 1] === quote || code[at + 1] === '\\')) at++;
      value += code[at];
    }
    const formatted = /(?:^|[^\w])[fF][rR]?$|(?:^|[^\w])[rR][fF]$/.test(text);
    found.push({text: value, dynamic: formatted || quote === '`' && value.includes('${') || quote === '"' && value.includes('$')});
    text += '\x01' + (found.length - 1) + '\x01';
    index = at;
  }
  return {text, found};
}
// Arguments of the call whose `(` is at `open`, split at top-level commas.
function callArgs(text: string, open: number) {
  const args: string[] = [];
  let depth = 0, start = open + 1;
  for (let at = open; at < text.length; at++) {
    const char = text[at];
    if (char === '(' || char === '[' || char === '{') depth++;
    else if (char === ')' || char === ']' || char === '}') {
      if (--depth === 0) { args.push(text.slice(start, at)); break; }
    } else if (char === ',' && depth === 1) { args.push(text.slice(start, at)); start = at + 1; }
  }
  return args.map(item => item.trim()).filter((item, index, list) => item || index < list.length - 1);
}
// Which arguments a call writes: indexes, `open` (mode decides), `shell` (runs a command), `self` (the
// receiver, unknown: unresolved). Qualified names where a bare one is common for something else.
type Api = number[] | 'open' | 'shell' | 'self';
const FS = String.raw`(?:(?:fs|fsp|promises|fs\.promises|Deno|os|File|FileUtils)\.)`;
const API: [RegExp, Api][] = [
  [/^(?:(?:io|codecs|File|fs|fsp|promises|builtins)\.)?open(?:Sync)?$/, 'open'],
  [new RegExp(`^${FS}?(?:writeFile|appendFile|writeTextFile|createWriteStream|file_put_contents)(?:Sync)?$|^File\\.(?:write|binwrite)$`), [0]],
  [new RegExp(`^${FS}(?:rm|rm_f|rm_r|rm_rf|rmtree|remove|removedirs|delete|truncate|mkdir_p|makedirs|mkdtemp|touch)(?:Sync)?$`), [0]],
  [/^(?:rm|rmdir|unlink|mkdir|truncate)(?:Sync)?$|^(?:fs|fsp|promises|Deno|os|File|FileUtils)\.(?:rmdir|unlink|mkdir)(?:Sync)?$/, [0]],
  [new RegExp(`^${FS}?(?:rename|renames|replace|mv|move)(?:Sync)?$`), [0, 1]],
  [new RegExp(`^${FS}?(?:copyFile|cp|cp_r|copy|symlink|link|ln|ln_s)(?:Sync)?$`), [1]],
  [/^shutil\.(?:copy|copy2|copyfile|copytree|copymode|copystat)$/, [1]], [/^shutil\.move$/, [0, 1]], [/^shutil\.rmtree$/, [0]],
  [/^(?:os\.(?:system|popen)|subprocess\.\w+|(?:child_process|cp|childProcess)\.\w+|exec(?:Sync|File|FileSync)?|spawn(?:Sync)?|system|popen|Deno\.Command)$/, 'shell'],
  [/^\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Copy|Replace)\w*$/i, [1]],
  [/^\[(?:System\.)?IO\.(?:File|Directory)\]::Move\w*$/i, [0, 1]],
  [/^\[(?:System\.)?IO\.(?:File|Directory)\]::(?:Write|Append|Create|Delete|Set|Encrypt|Decrypt)\w*$/i, [0]],
  [/^(?:\[(?:System\.)?IO\.StreamWriter\]::new|(?:System\.)?IO\.StreamWriter)$/i, [0]],
];
// Methods on an object: a .NET save/copy writes its argument; a pathlib method writes its receiver.
const METHOD: [RegExp, Api][] = [[/^(?:Save|SaveAs|CopyTo|MoveTo)$/, [0]], [/^(?:Delete|CreateText|AppendText)$/, 'self'],
  [/^(?:write_text|write_bytes|touch|mkdir|unlink|rmdir|symlink_to|hardlink_to)$/, 'self']];
const PATH_RECEIVER = /\bPath\s*\(\s*\x01(\d+)\x01\s*\)\s*\.\s*$/;
// `argv`: the words after the code on the command line (`python - a.md <<EOF`, `node -e "..." a.md`), which
// `sys.argv[1]` / `process.argv[1]` name; a test file passed so was refused as configuration (ADR-0461).
function codeWrites(code: string, templates: boolean, place: (item: Word | null) => void, run: (command: string) => void, argv?: Word[]) {
  const {text, found} = literals(code, templates);
  const literal = (arg: string | undefined) => {
    const match = /^(?:\w+\s*=\s*)?\x01(\d+)\x01$/.exec(arg ?? '');
    return match ? found[Number(match[1])] : null;
  };
  // undefined: no argv expression; null: one the line does not supply.
  const fromArgv = (expression: string) => {
    const index = /^(?:sys|process)\.argv\s*\[\s*(\d+)\s*\]$/.exec(expression.trim())?.[1];
    return index === undefined || !argv ? undefined : argv[Number(index) - 1] ?? null;
  };
  // A path given as a plain variable (`open(p, 'w')`, `WriteAllText($f, ...)`) stays a dynamic word with
  // its name, so the configuration gate can read the line's assignment of it; a name the code assigns once
  // from argv is that argument.
  const target = (arg: string | undefined) => {
    const direct = fromArgv(arg ?? '');
    if (direct !== undefined) return direct;
    const name = /^(?:\w+\s*=\s*)?(\$?[A-Za-z_]\w*)$/.exec(arg?.trim() ?? '')?.[1];
    if (name && argv) {
      const assigned = [...text.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*=(?!=)\\s*([^;\\n]*)`, 'g'))];
      const value = assigned.length === 1 ? fromArgv(assigned[0][1]) : undefined;
      if (value !== undefined) return value;
    }
    return literal(arg) ?? (name ? {text: name, dynamic: true} : null);
  };
  // A function's parameter (`def edit(p, pairs): open(p, 'w')`) holds what its calls pass: literal
  // arguments at every direct call are the paths written (a test file was refused as configuration because
  // the replaced text named `.orkestra/state`). A name two functions take, a call passing anything else, or
  // no direct call keeps the name.
  const params = new Map<string, {fn: string; index: number} | null>();
  for (const match of text.matchAll(/\b(?:def|function)\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>/g))
    (match[2] ?? match[4] ?? match[5]).split(',').forEach((item, index) => {
      const name = /^\s*([A-Za-z_$][\w$]*)/.exec(item)?.[1];
      if (name) params.set(name, params.has(name) ? null : {fn: match[1] ?? match[3], index});
    });
  // A loop name over an argv slice (`for p in sys.argv[1:]:`) is each of those words; a name the code
  // also assigns or loops over twice keeps the name.
  const loops = new Map<string, Word[] | null>();
  if (argv) for (const match of text.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\s+sys\.argv\s*\[\s*(\d+)\s*:\s*\]\s*:/g))
    loops.set(match[1], loops.has(match[1]) || new RegExp(`(?<![\\w.])${match[1]}\\s*=(?!=)`).test(text) ? null : argv.slice(Math.max(0, Number(match[2]) - 1)));
  const put = (arg: string | undefined) => {
    const each = loops.get(/^\s*([A-Za-z_]\w*)\s*$/.exec(arg ?? '')?.[1] ?? '');
    if (each) { for (const item of each) place(item); return; }
    const word = target(arg), param = word?.dynamic ? params.get(word.text) : undefined;
    const calls = param ? [...text.matchAll(new RegExp(`(?<![\\w$.])${param.fn.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))]
      .filter(call => !/\b(?:def|function)\s+$/.test(text.slice(0, call.index))) : [];
    const values = calls.map(call => literal(callArgs(text, call.index + call[0].length - 1)[param!.index]));
    if (!calls.length || values.some(value => !value)) place(word);
    else for (const value of values) place(value);
  };
  const words = (arg: string | undefined) => {
    const list =/^\[([^\]]*)\]$/.exec(arg ?? '')?.[1].split(',').map(item => literal(item.trim()));
    return list && list.length && list.every(item => item && !item.dynamic) ? list.map(item => "'" + item!.text.replaceAll("'", "'\\''") + "'") : null;
  };
  for (const match of text.matchAll(/(\[[\w.]+\]::\w+|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g)) {
    const name = match[1], before = text.slice(0, match.index), args = callArgs(text, match.index + match[0].length - 1);
    // A call on an expression (`x).name(`, `'a'.name(`) is a method unless the receiver is `require('fs')`;
    // a dotted name that is no known module call (`p.mkdir(`, `$xml.Save(`) is a method too.
    const onValue = /[)\]\x01]\s*\.\s*$/.test(before) && !/\brequire\s*\(\s*\x01\d+\x01\s*\)\s*(?:\.\s*promises\s*)?\.\s*$/.test(before);
    let api = onValue ? undefined : API.find(([pattern]) => pattern.test(name))?.[1];
    if (!api && (onValue || name.includes('.'))) {
      const leaf = name.split('.').at(-1)!, receiver = onValue ? PATH_RECEIVER.exec(before)?.[1] : undefined;
      api = receiver !== undefined && /^(?:rename|replace)$/.test(leaf) ? [0] : METHOD.find(([pattern]) => pattern.test(leaf))?.[1];
      if (api === 'self') { place(receiver === undefined ? null : found[Number(receiver)]); continue; }
      if (api && receiver !== undefined) place(found[Number(receiver)]);
    }
    if (!api || Array.isArray(api) && !args.length) continue;
    if (api === 'shell') {
      const command = literal(args[0]);
      const list = words(args[0]) ?? (command && !command.dynamic && words(args[1]) ? ["'" + command.text + "'", ...words(args[1])!] : null);
      if (list) run(list.join(' '));
      else if (command && !command.dynamic) run(command.text);
      else place(null);
      continue;
    }
    if (api === 'open') {
      // Python/Ruby/Node `open(path, mode)`, Perl `open(FH, '>', path)` and `open(FH, '>path')`.
      const mode = literal(args.find((arg, index) => index === 1 || /^mode\s*=/.test(arg)) && (args.find(arg => /^mode\s*=/.test(arg)) ?? args[1]));
      if (args.length >= 3 && mode && /^\+?[<>]/.test(mode.text)) { if (/[>+]/.test(mode.text)) put(args[2]); continue; }
      const inline = mode && /^\s*(\+?>{1,2}|\+<)\s*(.+)$/.exec(mode.text);
      if (inline) { place({text: inline[2], dynamic: mode!.dynamic}); continue; }
      if (args.length < 2 && !args.some(arg => /^mode\s*=/.test(arg))) continue;
      if (!mode || mode.dynamic) { place(null); continue; }
      if (/[wax+]/.test(mode.text)) put(args[0]);
      continue;
    }
    for (const index of api) put(args[index]);
  }
}
// Interpreters and the switch that hands them inline code; a shell or interpreter without a program
// argument reads its program from stdin (a heredoc body here).
const INTERPRETER = /^(?:python[\d.]*|py|pypy\d*|node|bun|deno|ruby|perl|php)$/;
const CODE_SWITCH = /^(?:-c|-e|-E|-p|-r|--eval|--print|eval)$/;
const SHELLS = /^(?:bash|sh|zsh|dash|ksh|ash|pwsh|powershell)$/;
const MAX_SCRIPT = 64 * 1024, MAX_DEPTH = 3;
// Commands whose output is text the shell itself produced (ADR-0384): `sed -i`, `perl -i`, `tee`,
// PowerShell content writers. A copy, move or delete keeps the bytes and is no authored write.
const AUTHORS = /^(?:sed|perl|ruby|tee|tee-object|set-content|add-content|ac|out-file)$/;
function author(words: Word[]) {
  const head = words.find(item => item.dynamic || !(PREFIX.has(item.text.toLowerCase()) || /^\w+=/.test(item.text) || /^-/.test(item.text) || /^\d+[smhd]?$/.test(item.text)));
  return !!head && !head.dynamic && AUTHORS.test(head.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''));
}
// `authored` collects targets whose content the command line writes itself: redirections, heredocs,
// inline interpreter code and the AUTHORS commands (placed paths; a dynamic one as its text).
export function shellTargets(command: string, cwd: string, start: string | null = cwd, depth = 0, authored?: string[]): Candidate | null {
  let directory: string | null = start, write = false, unresolved = false;
  let stack: (string | null)[] = [];
  const frames: {directory: string | null; stack: (string | null)[]}[] = [];
  const targets: string[] = [], open: Candidate['open'] = [];
  const merge = (inner: Candidate | null) => {
    if (!inner) return;
    write = true; unresolved ||= inner.unresolved; targets.push(...inner.targets); open.push(...inner.open);
  };
  const nest = (text: string) => depth < MAX_DEPTH ? merge(shellTargets(text, cwd, directory, depth + 1, authored)) : place(null);
  const own = (item: Word | null) => {
    place(item);
    if (!authored || !item || !item.text || NULL_DEVICE.test(item.text)) return;
    const text = drivePath(item.text);
    authored.push(item.dynamic || (!isAbsolute(text) && directory === null) ? item.text : resolve(directory ?? cwd, text));
  };
  // A script the shell runs or sources is read like the command line; one that cannot be read is unresolved.
  // A PowerShell script's named parameters hold the caller's arguments: `& s.ps1 -path "$d\o.yaml"` writes
  // there, not to the default its `param()` names (the scratch copy was refused as configuration, ADR-0461).
  const script = (file: Word | undefined, args: Word[] = []) => {
    if (!file || file.dynamic || directory === null && !isAbsolute(drivePath(file.text))) { place(null); return; }
    let text: string;
    try {
      const path = resolve(directory ?? cwd, drivePath(file.text));
      if (statSync(path).size > MAX_SCRIPT) { place(null); return; }
      text = readFileSync(path, 'utf8');
    } catch { place(null); return; }
    const given = new Map<string, string>();
    if (/\.ps1$/i.test(file.text)) {
      for (let index = 0; index + 1 < args.length; index++)
        if (!args[index].dynamic && /^-[A-Za-z_]\w*$/.test(args[index].text) && !/^-/.test(args[index + 1].text))
          given.set(args[index].text.slice(1).toLowerCase(), args[++index].text);
      // A parameter the caller leaves out holds its default: `$path = (Join-Path $env:USERPROFILE '.orkestra\config\x.yaml')`.
      for (const match of text.matchAll(/\$([A-Za-z_]\w*)\s*=\s*\(?\s*Join-Path\s+(\$[\w:]+|'[^']*'|"[^"$]*")\s+('[^']*'|"[^"$]*")/gi))
        if (!given.has(match[1].toLowerCase())) given.set(match[1].toLowerCase(), match[2].replace(/^['"]|['"]$/g, '') + '\\' + match[3].slice(1, -1));
    }
    if (!given.size || depth >= MAX_DEPTH) { nest(text); return; }
    const inner = shellTargets(text, cwd, directory, depth + 1, authored);
    if (!inner) return;
    const values = bindings(text);
    for (const [name, value] of given) values.set(name, value);
    // Names the script binds are replaced; any other stays for the caller's line to resolve.
    const bind = (item: string, round = 0): string => round > 4 ? item : item.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (whole, name: string) => {
      const value = values.get(name.toLowerCase());
      return typeof value === 'string' ? bind(value, round + 1) : whole;
    });
    merge({...inner, open: inner.open.map(item => ({...item, text: item.text === null ? null : bind(item.text)}))});
  };
  const moved = (words: Word[]) => {
    const {named, positional} = powershellArgs(words.filter(item => !/^\/d$/i.test(item.text)));
    const found = named.path ?? named.literalpath ?? positional[0];
    const to = found && {...found, text: drivePath(found.text)};
    return !to || to.dynamic || to.text === '-' || to.text.startsWith('~') || /^[+-]\d+$/.test(to.text) || directory === null && !isAbsolute(to.text)
      ? null : resolve(directory ?? cwd, to.text);
  };
  // `git apply` / `git am` write what the patch names; a patch that cannot be read cannot be placed.
  const applied = (args: Word[]) => {
    if (args.some(item => /^(?:--check|--stat|--numstat|--summary|--cached|--index-only)$/.test(item.text))) return;
    const files = args.filter(item => item.dynamic || !item.text.startsWith('-'));
    if (!files.length) { place(null); return; }
    for (const file of files) {
      if (file.dynamic || directory === null && !isAbsolute(file.text)) { place(null); continue; }
      let text: string;
      try { text = readFileSync(resolve(directory ?? cwd, drivePath(file.text)), 'utf8'); } catch { place(null); continue; }
      const named = patchTargets(text);
      if (!named.length) place(null);
      for (const item of named) place({text: item, dynamic: false});
    }
  };
  const place = (item: Word | null) => {
    // Output thrown away is no write, so it is no candidate either (an empty scope too).
    if (item && !item.dynamic && NULL_DEVICE.test(item.text)) return;
    write = true;
    if (!item || item.dynamic || !item.text || item.text.startsWith('~')) { unresolved = true; open.push({text: item?.text || null, directory}); return; }
    const text = drivePath(item.text);
    if (!isAbsolute(text) && directory === null) { unresolved = true; open.push({text, directory}); return; }
    targets.push(resolve(directory ?? cwd, text));
  };
  for (const inner of substitutions(command)) nest(inner);
  // .NET and object calls outside string literals (`[IO.File]::WriteAllText('a', ...)`, `$xml.Save('a')`).
  const bodies: string[] = [], text = withoutBodies(command, bodies);
  if (text.includes('(')) codeWrites(text, false, place, nest);
  for (const segment of segments(text)) {
    if (segment.group === '(') { frames.push({directory, stack: [...stack]}); continue; }
    if (segment.group === ')') { const frame = frames.pop(); if (frame) ({directory, stack} = frame); continue; }
    // xargs keeps its own words: writerTargets reads its input as unknown targets.
    const start = commandStart(segment.words), words = start.fed ? segment.words : start.words, head = words[0]?.text.toLowerCase();
    const program = head?.replace(/^.*[\\/]/, '').replace(/\.exe$/, '') ?? '';
    // Only switches after the program: it reads its program from stdin.
    const fromStdin = () => readsStdin(words);
    if (head === 'cd' || head === 'chdir' || head === 'set-location' || head === 'sl') directory = moved(words.slice(1));
    else if (head === 'pushd' || head === 'push-location') {
      if (words.length > 1) { stack.push(directory); directory = moved(words.slice(1)); }
      else if (stack.length) { const top = stack.pop()!; stack.push(directory); directory = top; }
    } else if (head === 'popd' || head === 'pop-location') { if (stack.length) directory = stack.pop()!; }
    else if (head === 'source' || head === '.') script(words[1]);
    else if (head && /\.(?:sh|ps1)$/.test(head) && !words[0].dynamic) script(words[0], words.slice(1));
    else if (INTERPRETER.test(program)) {
      const flag = ({python: /^-c$/, py: /^-c$/, pypy: /^-c$/, node: /^(?:-e|-p|--eval|--print)$/, bun: /^(?:-e|-p|--eval|--print)$/,
        deno: /^eval$/, ruby: /^-e$/, perl: /^-[A-Za-z]*[eE]$/, php: /^-r$/} as Record<string, RegExp>)[program.replace(/[\d.]+$/, '')];
      const at = flag ? words.findIndex((item, index) => index > 0 && !item.dynamic && flag.test(item.text)) : -1;
      const templates = /^(?:node|bun|deno)$/.test(program);
      if (at > 0) {
        // Code whose only shell expansions sit inside its string literals (`open('$f')`) is read; a path holding one stays a
        // dynamic word the configuration gate reads through the line's bindings (ADR-0456). A command
        // substitution or a backtick leaves the code unknown.
        const code = words[at + 1];
        if (!code || code.dynamic && (/\$\(/.test(code.text) || command.includes('`') || literals(code.text, templates).text.includes('$'))) place(null);
        else codeWrites(code.text, templates, code.dynamic ? item => own(item?.text.includes('$') ? {...item, dynamic: true} : item) : own, nest, words.slice(at + 2));
      } else if (fromStdin()) {
        // Code from a pipe or file with no body on the line to read cannot be placed (`echo "..." | python -`).
        if (segment.piped && !bodies.length) place(null);
        // Python's `sys.argv[1]` is the first word after `-`; Node's stdin argv is left unread.
        const dash = words.findIndex((item, index) => index > 0 && !item.dynamic && item.text === '-');
        const argv = templates ? undefined : dash > 0 ? words.slice(dash + 1) : [];
        for (const body of bodies) codeWrites(body, templates, own, nest, argv);
      }
      for (const item of writerTargets(words) ?? []) (author(words) ? own : place)(item);
    } else {
      const nested = nestedCommand(words);
      if (nested === null) { write = true; unresolved = true; open.push({text: null, directory}); }
      else if (nested !== undefined) nest(nested);
      else if (SHELLS.test(program)) {
        const file = /^(?:pwsh|powershell)$/.test(program)
          ? words[words.findIndex(item => /^-f(?:ile)?$/i.test(item.text)) + 1]
          : words.slice(1).find(item => item.dynamic || !item.text.startsWith('-'));
        if (file && file !== words[0]) script(file);
        else if (fromStdin()) {
          if (segment.piped && !bodies.length) place(null);
          for (const body of bodies) nest(body);
        }
      }
      else if (head === 'git' && /^(?:apply|am)$/i.test(words[1]?.text ?? '')) applied(words.slice(2));
      else for (const item of writerTargets(words) ?? []) (author(words) ? own : place)(item);
    }
    for (const item of segment.redirects) own(item);
  }
  return write ? {targets: [...new Set(targets)], unresolved, open} : null;
}
// A shell or interpreter reads its program from stdin when no program argument follows its switches, or
// when that argument is `-` (`python - <path> <<EOF` hands the body its arguments; the body went unread).
function readsStdin(words: Word[]) {
  const first = words.slice(1).find(item => item.dynamic || !item.text.startsWith('-') || item.text === '-');
  return !first || !first.dynamic && first.text === '-';
}
// Commands a shell line runs, as word lists: separators, wrappers (`sudo`, `env`, `VAR=x`), nested
// shells (`bash -c`, `pwsh -Command`, `cmd /c`), substitutions and heredoc bodies a shell reads. The
// arguments of any other program are data. Inline interpreter code, an encoded PowerShell command and
// text past the nesting limit cannot be split into commands; they come back whole in `code` and the
// caller reads them conservatively.
// `programs`: the part of `code` an interpreter runs (`python -c`, `node -e`, `python - <<EOF`).
function invoked(command: string, depth = 0): {runs: Word[][]; code: string[]; programs: string[]} {
  const runs: Word[][] = [], code: string[] = [], programs: string[] = [];
  if (depth > MAX_DEPTH) return {runs, code: [command], programs};
  const merge = (inner: {runs: Word[][]; code: string[]; programs: string[]}) => {
    runs.push(...inner.runs); code.push(...inner.code); programs.push(...inner.programs);
  };
  // A quoted heredoc body is text: a backticked command in a note it writes runs nothing (ADR-0454).
  const bodies: string[] = [], expanding: string[] = [], text = withoutBodies(command, bodies, expanding);
  for (const inner of substitutions([text, ...expanding].join('\n'))) merge(invoked(inner, depth + 1));
  for (const segment of segments(text)) {
    if (segment.group) continue;
    const start = commandStart(segment.words), words = start.fed ? segment.words : start.words;
    if (!words.length) continue;
    const nested = nestedCommand(words);
    if (nested === null) {
      // `-EncodedCommand` is Base64 of UTF-16LE text: read it as the command it is.
      const at = words.findIndex(item => /^-(?:e|ec|enc\w*)$/i.test(item.text));
      const encoded = words[at + 1];
      if (encoded && !encoded.dynamic && /^[A-Za-z0-9+/=]+$/.test(encoded.text))
        merge(invoked(Buffer.from(encoded.text, 'base64').toString('utf16le'), depth + 1));
      else code.push(words.map(w => w.text).join(' '));
      continue;
    }
    if (nested !== undefined) { merge(invoked(nested, depth + 1)); continue; }
    const program = words[0].text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    const fromStdin = readsStdin(words);
    // A program fed through a pipe or a file with no body on the line is unknown: the line is its code.
    const unread = fromStdin && segment.piped && !bodies.length && (SHELLS.test(program) || INTERPRETER.test(program));
    if (unread) code.push(text);
    if (SHELLS.test(program) && fromStdin) { for (const body of bodies) merge(invoked(body, depth + 1)); continue; }
    if (INTERPRETER.test(program)) {
      const inline = words.findIndex((item, index) => index > 0 && CODE_SWITCH.test(item.text));
      const program = inline > 0 ? [words.slice(inline + 1).map(w => w.text).join(' ')] : fromStdin ? bodies : [];
      code.push(...program); programs.push(...program);
    }
    runs.push(words);
  }
  return {runs, code, programs};
}
// ADR-0473: the files a shell line prints whole: a reader (`cat`, `type`, `Get-Content`, `more`, `bat`) whose
// output is not piped on to another command and that takes no line count (`-n`, `-TotalCount`, `-Head`, `-Tail`).
const READERS = /^(?:cat|type|gc|get-content|more|bat|less)$/;
const COUNTED = /^-(?:n\d*|totalcount|head|tail|first|last)$/i;
export function shellReads(command: string, cwd: string): string[] {
  const list = segments(withoutBodies(command)).filter(segment => !segment.group);
  const found: string[] = [];
  list.forEach((segment, index) => {
    const words = commandStart(segment.words).words;
    const program = words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
    if (!program || !READERS.test(program) || list[index + 1]?.piped || words.some(word => COUNTED.test(word.text))) return;
    for (const word of words.slice(1)) {
      const text = word.text.replace(/^-(?:path|literalpath):/i, '');
      if (word.dynamic || !text || text.startsWith('-')) continue;
      found.push(resolve(cwd, text));
    }
  });
  return found;
}
const isReadTool = (name: string) => name === 'Read' || name === 'read_file';
const isAgentTool = (name: string) => name === 'Agent' || name === 'Task' || name === 'invoke_subagent';
// ADR-0486: a call goes to Claude only when no provider has quota left, or with a `Needs Claude:` line that names
// what only this chat has (MCP tools, connectors), recorded; any other call is sent back, every time.
const NEEDS_CLAUDE = /^\s*Needs Claude:\s*(.{20,}?)\s*$/im;
function delegateRedirect(root: string, args: Bag | undefined, now: number): string | null {
  const kind = typeof args?.subagent_type === 'string' ? args.subagent_type : 'general-purpose';
  const prompt = typeof args?.prompt === 'string' ? args.prompt : '';
  if (kind !== 'general-purpose' || /^Document: /m.test(prompt)) return null;
  const {ready, status} = quotaView(root, now);
  if (!ready.length) return null;
  const needs = NEEDS_CLAUDE.exec(prompt);
  if (needs) { logDelegate(root, {event: 'claude_exemption', reason: needs[1].slice(0, 300)}, now); return null; }
  return message('en', 'delegate_redirect', status);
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
// `git [-C dir] [-c key=value] [--git-dir=..] push ...` → 'push'.
function gitIndex(words: Word[]) {
  if (words[0]?.dynamic || words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') !== 'git') return undefined;
  let index = 1;
  while (words[index] && words[index].text.startsWith('-')) {
    index += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env)$/.test(words[index].text) ? 2 : 1;
  }
  return index;
}
function gitSubcommand(words: Word[]) {
  const index = gitIndex(words);
  return index === undefined ? undefined : words[index]?.text.toLowerCase();
}
// Branches a push updates, read from the line: `git push [remote] [refspec...]` with `-u`, `src:dst`,
// `HEAD:dst`, `refs/heads/dst`; no refspec (or `HEAD`) is the current branch, asked from git with the
// line's own global options (`-C dir`). null when any target cannot be told: a dynamic word, inline
// code, `--all`/`--mirror`/`--tags`, a delete, a non-branch ref, a detached HEAD (fail-closed).
const PUSH_VALUE = /^(?:-o|--push-option|--repo|--receive-pack|--exec)$/;
const PUSH_MANY = /^(?:--all|--branches|--mirror|--tags|--follow-tags|--delete|--prune|-[a-zA-Z]*d[a-zA-Z]*)$/;
const BRANCH = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;
export function pushBranches(command: string, cwd: string): string[] | null {
  const {runs, code} = invoked(command);
  if (code.some(text => /\bgit\b.*\bpush\b/i.test(text))) return null;
  // The current branch is the one of the folder the push runs in (after the line's own `cd`).
  const places = pushPlaces(command, cwd);
  let nth = 0;
  const found: string[] = [];
  for (const words of runs) {
    if (words[0]?.dynamic && /\bgit\b.*\bpush\b/i.test(words.map(w => w.text).join(' '))) return null;
    const index = gitIndex(words);
    if (index === undefined || words[index]?.text.toLowerCase() !== 'push') continue;
    const where = places?.[nth++]?.cwd ?? cwd;
    const globals = words.slice(1, index);
    if (globals.some(word => word.dynamic)) return null;
    let current: string | null | undefined;
    const head = () => {
      if (current !== undefined) return current;
      const run = spawnSync('git', [...globals.map(w => w.text), 'symbolic-ref', '--short', '-q', 'HEAD'], {cwd: where, encoding: 'utf8', windowsHide: true});
      return current = run.status === 0 && run.stdout.trim() ? run.stdout.trim() : null;
    };
    const positional: string[] = [];
    for (let at = index + 1; at < words.length; at++) {
      const word = words[at];
      if (word.dynamic) return null;
      if (word.text === '--') { for (const rest of words.slice(at + 1)) { if (rest.dynamic) return null; positional.push(rest.text); } break; }
      if (PUSH_MANY.test(word.text) || /^--(?:delete|all|mirror|tags)=/.test(word.text)) return null;
      if (PUSH_VALUE.test(word.text)) { at++; continue; }
      if (word.text.startsWith('-')) continue;
      positional.push(word.text);
    }
    const refspecs = positional.length > 1 ? positional.slice(1) : ['HEAD'];
    for (const refspec of refspecs) {
      const spec = refspec.replace(/^\+/, '');
      if (spec.startsWith(':')) return null;  // `:dst` deletes dst
      let target = spec.includes(':') ? spec.slice(spec.lastIndexOf(':') + 1) : spec;
      if (target === 'HEAD' || target === '@') { const branch = head(); if (!branch) return null; target = branch; }
      target = target.replace(/^refs\/heads\//, '');
      if (!target || target.startsWith('refs/') || !BRANCH.test(target) || target.includes('..') || target.includes('//')) return null;
      found.push(target);
    }
  }
  return found.length ? [...new Set(found)] : null;
}
// Where each `git push` of a line runs: `cwd` moved by the line's own `cd`/`Set-Location`/`pushd`
// (`cwd`) and then by `git -C` (`repo`). The push's repository picks its project profile, not the
// session folder (wrong deny 27.11.2026: an RNV session pushing C:\Mert\orkestra got the rnv rule).
// null when a push sits where its folder cannot be told: a nested shell, a substitution, inline code,
// a dynamic or relative-to-unknown `cd`, `--git-dir`/`--work-tree`; the caller keeps the session folder.
export function pushPlaces(command: string, cwd: string): {cwd: string; repo: string}[] | null {
  return gitPlaces(command, cwd, (words, at) => words[at]?.text.toLowerCase() === 'push');
}
// The same for the git runs `match` picks (a whole-tree command for the write lock, ADR-0438).
function gitPlaces(command: string, cwd: string, match: (words: Word[], at: number) => boolean): {cwd: string; repo: string}[] | null {
  const pushes = invoked(command).runs.filter(words => { const at = gitIndex(words); return at !== undefined && match(words, at); });
  if (!pushes.length || substitutions(command).length) return null;
  const places: {cwd: string; repo: string}[] = [];
  let directory: string | null = cwd;
  const stack: (string | null)[] = [], frames: {directory: string | null; stack: (string | null)[]}[] = [];
  const moved = (words: Word[]) => {
    const {named, positional} = powershellArgs(words.filter(item => !/^\/d$/i.test(item.text)));
    const found = named.path ?? named.literalpath ?? positional[0];
    if (!found || found.dynamic || directory === null) return null;
    const text = drivePath(found.text);
    return text === '-' || text.startsWith('~') || /^[+-]\d+$/.test(text) ? null : resolve(directory, text);
  };
  for (const segment of segments(withoutBodies(command))) {
    if (segment.group === '(') { frames.push({directory, stack: [...stack]}); continue; }
    if (segment.group === ')') { const frame = frames.pop(); if (frame) ({directory} = frame), stack.splice(0, stack.length, ...frame.stack); continue; }
    const words = segment.words, head = words[0]?.dynamic ? '' : words[0]?.text.toLowerCase();
    if (head === 'cd' || head === 'chdir' || head === 'set-location' || head === 'sl') directory = words.length > 1 ? moved(words.slice(1)) : null;
    else if (head === 'pushd' || head === 'push-location') { stack.push(directory); directory = moved(words.slice(1)); }
    else if (head === 'popd' || head === 'pop-location') directory = stack.length ? stack.pop()! : null;
    const at = gitIndex(words);
    if (at === undefined || !match(words, at)) continue;
    if (directory === null) return null;
    let repo = directory;
    for (let index = 1; index < at; index++) {
      const word = words[index];
      if (/^(?:--git-dir|--work-tree)(?:=|$)/.test(word.text)) return null;
      if (word.text === '-C') { const to = words[++index]; if (!to || to.dynamic) return null; repo = resolve(repo, drivePath(to.text)); }
      else if (/^(?:-c|--namespace|--exec-path|--config-env)$/.test(word.text)) index++;
    }
    places.push({cwd: directory, repo});
  }
  // Every push the reader found must be placed here, or one is hidden where this walk cannot see it.
  return places.length === pushes.length ? places : null;
}
// Branch test for a push the profile rule would let through: branches outside `allowed_push_branches`
// stay closed whatever the rule. A protected branch (the default branch, main, master, dev) opens only
// when the profile names it exactly, never through a wildcard: the orkestra profile lists `main` (work
// goes through main), a profile with `feature/*`, `fix/*` keeps main and dev closed (27.11.2026).
const PROTECTED_BRANCHES = ['main', 'master', 'dev'];
export function pushRefusal(event: HookEvent, github: Bag): {key: string; arg: string} | null {
  const patterns: string[] = Array.isArray(github?.allowed_push_branches) ? github.allowed_push_branches : [];
  const arg = (branch?: string) => JSON.stringify({branch, patterns});
  const named = event.tool === 'mcp' ? pick(event.args, ['branch']) : undefined;
  const branches = event.tool === 'shell' && event.command ? pushBranches(event.command, event.cwd)
    : typeof named === 'string' && BRANCH.test(named) && !named.includes('..') ? [named] : null;
  if (!branches) return {key: 'push_unresolved', arg: arg()};
  const closed = [...PROTECTED_BRANCHES, ...(typeof github?.default_branch === 'string' ? [github.default_branch] : [])];
  for (const branch of branches) {
    if (closed.includes(branch) && !patterns.includes(branch)) return {key: 'push_protected', arg: arg(branch)};
    if (!patterns.some(pattern => branchMatches(pattern, branch))) return {key: 'push_unlisted', arg: arg(branch)};
  }
  return null;
}
// `gh [-R repo] pr create|edit|comment|close|merge` → the action.
function ghPr(words: Word[]) {
  if (words[0]?.dynamic || words[0]?.text.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '') !== 'gh') return undefined;
  let index = 1;
  while (words[index] && words[index].text.startsWith('-')) index += /^(?:-R|--repo)$/.test(words[index].text) ? 2 : 1;
  const action = words[index]?.text === 'pr' ? words[index + 1]?.text.toLowerCase() : undefined;
  return action && /^(?:create|edit|comment|close|merge)$/.test(action) ? action : undefined;
}
// Readers that take a path argument but never write.
const READ_TOOL = /^(read|glob|grep|ls|view|view_file|list_dir|read_file|read_many_files|list_files|list_directory|search|find|find_by_name|codebase_search|grep_search|file_search|semantic_search|notebookread|view_code_item|read_url_content|webfetch|websearch|toolsearch|todowrite|task|agent|skill|bashoutput|killshell|read_lints)$/i;
// A reader by name: a read verb first (`view_file_outline`, `getFileInfo`, `searchFiles`) and no write verb.
const READ_VERB = /^(?:read|view|list|get|search|find|grep|glob|lookup|inspect|show|describe|query|lsp)(?:[_\-.]|[A-Z]|$)/;
const reader = (leaf: string) => READ_TOOL.test(leaf) || READ_VERB.test(leaf.charAt(0).toLowerCase() + leaf.slice(1)) && !MCP_WRITE.test(leaf)
  || /^lsp$/i.test(leaf);
const MCP_WRITE = /(write|edit|create|move|delete|patch|replace|append|rename|copy|mkdir|update|insert|save|remove|overwrite|truncate)/i;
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
export function patchTargets(patch: string) {
  const found: string[] = [];
  // Codex headers; a unified diff's `---`/`+++` pair (a lone `--- ` line is a removed `-- ` line);
  // git's rename lines.
  for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$|^\*\*\* Move to:\s*(.+?)\s*$|^--- (?:a\/)?(.+?)\s*\r?\n\+\+\+ (?:b\/)?(.+?)\s*$|^rename (?:from|to) (.+?)\s*$/gm)) {
    for (const file of [match[1], match[2], match[3], match[4], match[5]])
      if (file && file !== '/dev/null') found.push(file);
  }
  return [...new Set(found)];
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
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max - 3) + '...' : text;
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
  const sql = event.tool === 'mcp' ? pick(event.args, ['sql','query','statement']) : undefined;
  if (shellDeletion(event.command, event.cwd) || forcePush(event.command) || deletion(sql)) return deny('deletion');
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
  if (event.tool === 'shell' && event.command && settingsCommand(event.command)) {
    if (!context.settings) return deny('settings');
    return {decision:'allow'};
  }
  if (context.root && (event.tool === 'write' || event.tool === 'delete') && event.path
      && guarded(context.root).some(path => within(path, resolve(event.cwd, event.path!)))
      && !delegateWork(context.root, resolve(event.cwd, event.path))
      // The decision ledger (ADR-0448) is the user's editable record, neither configuration nor task state.
      && !(event.tool === 'write' && within(join(context.root, 'state', 'memory'), resolve(event.cwd, event.path))))
    return deny('config');
  if (event.tool === 'shell' && event.command && configWrite(event.command, event.cwd, context.root)) return deny('config');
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
// ---- handoff (ADR-0367) -----------------------------------------------------------------------
// Headless sessions start their own successor; an interactive chat is moved by the user.
const headless = (platform: string, entry: string | undefined) => platform === 'claude-code' && !!entry && /^sdk/.test(entry);
const RESUME = /\b(?:burada devam|continue here)\b/i;
// The user's own handoff command (ADR-0387): `takeover` or `handoff`, slash optional, as the whole
// prompt, so a sentence that mentions it does not hand off. Picked from the slash menu it arrives as
// `/orkestra:handoff` (revision 2).
const MANUAL = /^\s*(?:\/(?:orkestra:)?)?(?:takeover|handoff)\s*$/i;
// ADR-0471: the user turns automatic handoff off or on for this chat, as the whole prompt like MANUAL.
const HOLD = /^\s*(?:\/(?:orkestra:)?)?(?:devir kapal[ıi]|handoff off)\s*$/i;
const RELEASE = /^\s*(?:\/(?:orkestra:)?)?(?:devir a[çc][ıi]k|handoff on)\s*$/i;
function handedOff(language: unknown, record: Pick<HandoffRecord, 'name' | 'context' | 'opened' | 'archived' | 'commit' | 'open_fix'>, prompt: string) {
  return message(language, 'handed_off', JSON.stringify({name: record.name, context: record.context, prompt,
    opened: record.opened, archived: record.archived, commit: record.commit, fix: record.open_fix}));
}
// ADR-0421: the prompt refused in a handed-off desktop chat goes to the successor the mod opens right after.
// ADR-0515: every refused prompt goes, not only the last (each one overwrote the one before), and each is kept on the
// record too: the mod reads the request once, so a prompt refused after that reached the successor only through
// the paste text. The successor's first prompt hook adds the ones its own prompt does not carry.
function carryPrompt(root: string, session: string, record: FoundRecord, key: string, prompt: string) {
  if (!prompt.trim()) return;
  try {
    const late = [...(record.late ?? []), redact(clip(prompt.trim(), 4000))];
    writeRecord({...record, late: [...new Set(late)].slice(-10)}, key);
  } catch (error) { console.error('orkestra handoff late prompt: ' + (error instanceof Error ? error.message : String(error))); }
  if (record.opened !== 'requested') return;
  try {
    const file = requestFile(root, session);
    if (!existsSync(file)) return;
    const request = JSON.parse(readFileSync(file, 'utf8'));
    const carried = [...(Array.isArray(request.carried) ? request.carried : []), prompt.trim()];
    writeFileSync(file, JSON.stringify({...request, carried, prompt: launchPrompt(successorPrompt(record, key, carried.join('\n\n')))}, null, 2));
  } catch (error) { console.error('orkestra handoff request: ' + (error instanceof Error ? error.message : String(error))); }
}
// The refused prompts the successor's own prompt does not already carry (it comes as one line, ' · ' joined).
const bare = (text: string) => text.replace(/[\s·]+/g, '');
export function lateMessages(record: Pick<HandoffRecord, 'late'>, prompt: string) {
  const own = bare(prompt);
  const left = (record.late ?? []).filter(text => !own.includes(bare(text)));
  return left.length ? '## Messages the user sent while the chat was handed off (after the document was written; answer them in order)\n'
    + left.map((text, index) => `### ${index + 1}\n${text}`).join('\n') : '';
}
// K-5: the desktop mod clears a handed-off chat and submits the handoff prompt (ADR-0429), but a message queued
// before it (another session's, a notification) runs first: live 09.12.2026 a cleared chat worked 11.7 minutes
// without the document, to 210k, and handed off again at once when the prompt came (11 of 237 handoffs since
// 02.12.2026). The mod writes the cleared chat's new session id to the request's `.taken.json`; the first prompt
// of that session takes the document, whatever sent it. Only requests written in the last day are read.
const CLEARED_AGE = 86400000;
function clearedHandoff(root: string, session: string, now: number): {key: string; directory: string} | null {
  const folder = desktopRequests(root);
  if (!existsSync(folder)) return null;
  for (const name of readdirSync(folder)) {
    if (!name.endsWith('.taken.json')) continue;
    const file = join(folder, name);
    try {
      if (now - statSync(file).mtimeMs > CLEARED_AGE) continue;
      const taken = JSON.parse(readFileSync(file, 'utf8'));
      if (taken?.cleared_session === session && typeof taken.key === 'string')
        return {key: taken.key, directory: typeof taken.record === 'string' ? dirname(taken.record) : ''};
    } catch (error) { console.error('orkestra handoff request ' + file + ': ' + (error instanceof Error ? error.message : String(error))); }
  }
  return null;
}
// Push policy check for a tree and branch (ADR-0487): allowed only when the tree's project profile
// sets github.actions.push='allow' and pushRefusal does not refuse the branch.
function pushAllowedFor(root: string, tree: string, env: Bag = process.env): (branch: string) => boolean {
  const project = findProject(root, tree, env)?.project ?? 'default';
  let github: Bag;
  try { github = loadProfile(root, project).policy?.github ?? {}; } catch { return () => false; }
  if (github?.actions?.push !== 'allow') return () => false;
  return (branch: string) => !pushRefusal(
    {platform: 'claude-code', event: 'PreToolUse', phase: 'pre', tool: 'mcp', name: 'push', args: {branch}, cwd: tree, session: ''},
    github,
  );
}
// The successor opener (ADR-0374) with what the platform tells about the surface.
const opener = (root: string, options: Options, state: HookState, env: Bag, cwd?: string) =>
  ({open: options.open, entry: state.entry, model: state.answering ?? state.model, env, cwd, works: state.works,
    watched: state.watched, push: (tree: string, branch: string) => pushAllowedFor(root, tree, env)(branch)});
// Turn end (and compaction): decide with the measured context.
// Cache write price of the answering model in cache-read tokens; an unpriced model is noted for doctor.
function priced(root: string, platform: string, state: HookState) {
  const model = state.answering ?? state.model;
  const profile = profileFor(model);
  const units = writeUnits(profile, cacheLifetime(profile, state.ttl));
  if (units === null && model && model !== UNKNOWN_MODEL) noteUnpriced(root, platform, model);
  return units;
}
// task null: a chat without a task whose turn was wound up at the ceiling (ADR-0417); its work is
// unfinished, so it hands off at this turn end instead of at the next request (revision 3).
function stopHandoff(root: string, store: Store | null, task: Bag | null, event: HookEvent, state: HookState, workspace: string, options: Options): Outcome | null {
  const asked = event.phase === 'stop' ? state.summary : undefined;
  if (event.phase === 'stop') state.summary = undefined;
  if (state.handoff || (state.stay && !asked)) return null;
  if (!asked && (state.context === undefined || (task && task.status !== 'open'))) return null;
  const values = calibration(store, root, event.platform);
  // ADR-0434: Claude Code's Stop can send the turn back to the model, which still has the cache warm
  // (a headless process too, within its own turn): the old chat writes its handoff state first.
  const summary = (event.platform === 'claude-code' || event.platform === 'antigravity') && event.phase === 'stop';
  // A headless turn ends its process: the next `-p --resume` process wrote the whole conversation to
  // the cache again on every turn (C10 r8, handoff-dose-claude-resume.json), so its next call is cold.
  const decided = decideHandoff({context: state.context ?? 0, window: decisionWindow(root, event.platform, state.window ?? windowFor(null)),
    cold: headless(event.platform, state.entry), write: priced(root, event.platform, state), summary: summary && !asked && !stateBlock(event.message),
    interactive: summary && !headless(event.platform, state.entry), reread: rereadOf(state, event.transcript), compaction: compactionPoint(root, event.platform),
    remaining: task ? remainingCalls(task as any, values.calls_per_criterion, values.min_calls) : null, ...values});
  const decision: Decision = asked ? {...decided, choice: 'handoff', reason: asked.reason} : decided;
  if (!asked && decision.choice === 'handoff' && summary && !stateBlock(event.message)) {
    state.summary = {reason: decision.reason, task: task?.id ?? null};
    state.wrap = GRACE + 1;
    return {block: true, reason: message('en', 'handoff_state')};
  }
  if (decision.choice !== 'handoff') {
    // Compaction keeps the chat: a backup document goes back in after it (SessionStart `compact`).
    if (event.phase === 'compact' && store) {
      const directory = join(store.directory, 'handoffs');
      mkdirSync(directory, {recursive: true});
      writeFileSync(join(directory, sessionKey(event.session) + '.compact.md'),
        handoffDocument({task, archive: '-', transcript: event.transcript, workspace}));
    }
    return null;
  }
  // ADR-0440: a turn-end handoff without the user's prompt or command leaves an answer the desktop clear
  // removes seconds later (live 01.12.2026: written 10:12:28, cleared 10:12:36.8). It is this turn's text
  // before the block, or the turn before when this turn only wrote the block (ADR-0434 K1).
  const own = String(event.message ?? '').split(STATE_HEADING)[0].trim();
  const unseen = asked?.prompt || asked?.reason === 'user' ? null
    : own.length > 40 ? own : conversation(event.transcript).answers.at(-1) ?? null;
  const done = performHandoff({from: state.successorOf, store, taskId: asked ? asked.task : task?.id ?? null, session: event.session, decision, workspace, transcript: event.transcript,
    name: chatTitle(event, state), headless: headless(event.platform, state.entry), launch: options.launch, root, platform: event.platform,
    pending: asked?.prompt, state: stateBlock(event.message), unseen, ...opener(root, options, state, options.env ?? process.env, event.cwd)});
  // The user chose "burada devam" on this record: no new notice, no lock.
  if (!done.created && done.record.old_session === 'resumed') return null;
  state.handoff = done.key;
  releaseLock(root, digest([event.platform, event.session]));
  if (done.record.launch === 'started') return {};
  // Cursor and Antigravity show no Stop message to the user: the paste text comes with the refusal of
  // the next prompt (Antigravity PreInvocation, revision 7), before any model call.
  return {notice: handedOff(task?.language, done.record, done.record.prompt)};
}
// ADR-0417: the handoff point is checked after every tool call, not only at turn end. Live 29.11.2026
// one turn ran 261 calls from 72k to 537k (45.5M tokens read past the 400k ceiling) before its first Stop.
// Past the ceiling the model gets one note to wind up; after GRACE more calls its tools stop, and Stop hands off.
export const GRACE = 8;
// The context of the last model call in the lines appended since `offset`.
function lastContext(path: string, offset: number) {
  const read = appended(path, offset);
  let context: number | null = null, model: string | null = null;
  for (const line of read.lines) {
    if (!line.includes('"usage"')) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    const usage = entry?.message?.usage;
    if (entry?.type !== 'assistant' || !usage || typeof usage !== 'object') continue;
    const count = (key: string) => Number.isSafeInteger(usage[key]) && usage[key] > 0 ? usage[key] : 0;
    context = count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
    if (typeof entry.message.model === 'string' && entry.message.model !== '<synthetic>') model = entry.message.model;
  }
  return {context, model, offset: read.offset};
}
// ADR-0478: work, as opposed to reading: a commit or a write outside the temporary and scratch folders.
const worked = (event: HookEvent) => (event.tool === 'shell' && /\bgit\s+commit\b/i.test(event.command ?? ''))
  || (toolTargets(event)?.targets ?? []).some(target => !scratch(target));
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// A successor state from before ADR-0478 has only `settled`, its first turn's end: it counts as reading only when
// that turn wrote nothing, else the context of the call that made the first write does. The Claude Code
// transcript tells; one that cannot (none, another format) gives 0, no exemption.
function rereadOf(state: HookState, transcript: string | undefined): number | undefined {
  if (state.reread !== undefined || state.settled === undefined) return state.reread;
  let reread = 0;
  if (transcript && existsSync(transcript)) {
    for (const line of readFileSync(transcript, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let entry: Bag;
      try { entry = JSON.parse(line); } catch { continue; }
      const usage = entry?.message?.usage;
      if (entry?.type !== 'assistant' || entry.isSidechain || !usage || typeof usage !== 'object') continue;
      const count = (key: string) => Number.isSafeInteger(usage[key]) && usage[key] > 0 ? usage[key] : 0;
      const context = count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
      const cwd = typeof entry.cwd === 'string' ? entry.cwd : process.cwd();
      const wrote = (Array.isArray(entry.message.content) ? entry.message.content : []).some((part: Bag) => part?.type === 'tool_use' && (
        WRITE_TOOLS.has(part.name) && typeof part.input?.file_path === 'string' && !scratch(resolve(cwd, part.input.file_path))
        || typeof part.input?.command === 'string' && /^(?:Bash|PowerShell)$/.test(part.name) && (/\bgit\s+commit\b/i.test(part.input.command)
          || (shellTargets(part.input.command, cwd)?.targets ?? []).some(target => !scratch(target)))));
      if (wrote) { reread = context; break; }
      if (context >= state.settled) { reread = state.settled; break; }
    }
  }
  return state.reread = reread;
}
// The handoff point for the desktop band (ADR-0478): `state/point/<platform>/<session>.json`, the context now,
// where this chat hands off and whether that is the successor exemption's limit.
function notePoint(root: string, event: HookEvent, context: number | undefined, point: number, exempt: boolean) {
  const folder = join(root, 'state', 'point', event.platform);
  try {
    mkdirSync(folder, {recursive: true});
    writeText(join(folder, event.session.replace(/[^\w.-]/g, '_') + '.json'), JSON.stringify({context: context ?? null, point, exempt}));
  } catch { /* the band keeps its own share */ }
}
// Runs after the tool call's own handling (its state is saved): reads only the new transcript lines.
function windUp(platform: string, eventName: string, raw: Bag, options: Options): string | null {
  if (platform !== 'claude-code' || (PHASES[eventName] !== 'post' && PHASES[eventName] !== 'failed')) return null;
  const root = options.root ?? rootPath(), env = options.env ?? process.env, event = normalize(platform, eventName, raw);
  // ADR-0451: a subagent's call is not the chat's turn; the wind-up note would reach the subagent.
  if (event.agent || !event.transcript || !existsSync(event.transcript)) return null;
  const file = stateFile(root, event), state = readState(file);
  if (state.handoff || state.stay) return null;
  const read = lastContext(event.transcript, Math.max(state.live ?? 0, state.offset));
  state.live = read.offset;
  if (read.context !== null) state.context = read.context;
  if (read.model) {
    state.answering = read.model;
    state.window = windowFor(read.model, options.window ?? Number(env.ORKESTRA_CONTEXT_WINDOW));
  }
  const {point, exempt} = handoffPoint(root, platform, state.window ?? windowFor(null), rereadOf(state, event.transcript));
  notePoint(root, event, state.context, point, exempt);
  let note: string | null = null;
  if ((state.context ?? 0) < point) state.wrap = undefined;
  else if (state.wrap === undefined) {
    state.wrap = 0;
    note = message('en', 'wrap_up', JSON.stringify({context: state.context, ceiling: point, grace: GRACE}));
  }
  try { writeText(file, JSON.stringify(state)); } catch { mkdirSync(join(root, 'state', 'hooks'), {recursive: true}); writeText(file, JSON.stringify(state)); }
  return note;
}
// The two calls a handed-off desktop chat still makes (ADR-0374): the successor's start, carrying
// this handoff's key in its prompt, and the archive of the chat itself.
const MOD_READS = new Set(['mcp__ccd_window__get_window_layout', 'mcp__ccd_session_mgmt__get_session', 'mcp__ccd_session_mgmt__list_sessions']);
export function successorCall(event: Pick<HookEvent, 'name' | 'args'>, key: string) {
  if (event.name === 'mcp__ccd_session__start_session') return MARKER.exec(String(event.args?.prompt ?? ''))?.[1] === key;
  if (event.name === 'mcp__ccd_session_mgmt__archive_session') return event.args?.session_id === 'self';
  // The archive's lifecycle (ADR-0419): detach the successor (never this chat), read the layout, this
  // chat's state and its family. Refused, the successor stayed a side session and the archive did not hold.
  if (event.name === 'mcp__ccd_session_mgmt__detach_session') return !!event.args?.session_id && event.args.session_id !== 'self';
  return MOD_READS.has(event.name);
}
// Where this chat's handoff records may be: the project store, then root `state/handoffs/<platform>`.
const recordDirectories = (root: string, platform: string, store: Store | null) =>
  [...(store ? [handoffDirectory(root, platform, store)] : []), handoffDirectory(root, platform, null)];
// Prompt: a handed-off chat refuses the prompt before any model call and hands over the paste text;
// a successor gets the document into its context; a return after the cache expired re-decides with
// the cache write the next call would pay. Work of unknown size (no store, no open task, or a task
// whose criteria are all proven) counts as `min_calls` (revision 9) and hands off only here: a new
// request is new work, a finished chat nobody returns to costs nothing (revision 3).
function promptHandoff(platform: string, root: string, env: Bag, event: HookEvent, state: HookState, now: number, options: Options): Outcome | null {
  const found = findProject(root, event.cwd, env);
  const stored = !!found && existsSync(join(root, 'state', platform, found.project, 'task-v1.sqlite3'));
  const cleared = platform === 'claude-code' && !state.context && !state.successorOf ? clearedHandoff(root, event.session, now) : null;
  if (!stored && !state.handoff && !state.context && !cleared && !successorKey(event.prompt) && !MANUAL.test(event.prompt ?? '') && !CONTINUE.test(event.prompt ?? '')) return null;
  const prompt = event.prompt ?? '';
  const store = stored ? new Store(root, platform, found!.project) : null;
  const directories = recordDirectories(root, platform, store);
  const language = (taskId: string) => {
    if (taskId && store) return store.task(taskId).language;
    try { return found ? loadProfile(root, found.project).policy?.language : undefined; } catch { return undefined; }
  };
  // ADR-0434: an interactive Claude Code chat whose cache is still warm writes its handoff state in this
  // turn instead of answering; its Stop hands off with the block. A cold cache hands off now, without one.
  const lifetime = cacheLifetime(profileFor(state.answering ?? state.model), state.ttl);
  const cold = headless(platform, state.entry) || (!!state.lastAt && lifetime !== null && now - state.lastAt > lifetime * 1000);
  const summary = platform === 'claude-code' && !cold;
  const ask = (reason: Decision['reason'], task: string | null, pending?: string): Outcome => {
    state.summary = {reason, task, ...(pending ? {prompt: pending} : {})};
    state.wrap = GRACE + 1;
    return {context: message('en', 'handoff_state_prompt')};
  };
  try {
    if (state.handoff) {
      const record = readRecord(directories, state.handoff);
      if (record?.old_session === 'archived') {
        if (!RESUME.test(prompt)) {
          carryPrompt(root, event.session, record, state.handoff, prompt);
          return {block: true, reason: handedOff(language(record.task), record, successorPrompt(record, state.handoff, prompt))};
        }
        record.old_session = 'resumed';
        // ADR-0515: the refused prompts belong to this chat again; a later successor does not get them.
        delete record.late;
        state.stay = true;
        writeRecord(record, state.handoff);
        if (record.task && store) store.event(record.task, 'handoff_resumed', {});
      }
      state.handoff = undefined;
      return null;
    }
    if (HOLD.test(prompt) || RELEASE.test(prompt)) {
      state.stay = HOLD.test(prompt);
      return {block: true, reason: message(language(store?.active()?.id ?? ''), state.stay ? 'handoff_held' : 'handoff_released')};
    }
    const marker = successorKey(prompt);
    // K-5: the handoff prompt after an earlier prompt of this chat brought the document: nothing more to read.
    if (marker && marker === state.successorOf) return {block: true, reason: message(language(''), 'handoff_taken')};
    // ADR-0505: a first message `/devam` takes the newest handoff of this folder waiting here,
    // also one written on another machine and brought by the sync; the others waiting are named.
    const continuing = !marker && !cleared && !state.context && !state.successorOf && CONTINUE.test(prompt);
    // ADR-0535: `/devam` reads the other machines' newest live records first (one fetch); offline, what is here.
    if (continuing && env.ORKESTRA_LIVE !== 'off') try { fetchLive(root); } catch { /* offline: the records already here */ }
    const waiting = continuing ? waitingHandoffs(root, {platform, cwd: event.cwd, now}) : [];
    const key = marker && marker !== sessionKey(event.session) ? marker : cleared?.key ?? waiting[0]?.key;
    if (key) {
      const record = readRecord(cleared?.key === key && cleared.directory ? [...directories, cleared.directory] : directories, key)
        ?? findRecord(root, key, directories);
      const document = record ? documentHere(root, {...record, key}) : null;
      if (record && document) {
        // A record from another machine is only written there; this machine notes the key it took.
        if (!record.successor && isLocal(record) && !(record as {live?: boolean}).live) { record.successor = sessionKey(event.session); writeRecord(record, key); }
        markTaken(root, takenKey({...record, key}));
        state.successorOf = key;
        state.successorDocument = document.path;
        const others = waiting.slice(1).map(other => `- Devir anahtarı: ${other.key} · ${other.name} · ${other.at.slice(0, 16).replace('T', ' ')}`);
        // ADR-0440: the answer the clear removed reaches the user through the successor's first reply;
        // a systemMessage notice is folded shut on the desktop (live 01.12.2026).
        const late = lateMessages(record, prompt);
        // ADR-0535: a live record's chat may still run; its uncommitted work is a ref of the origin.
        const notes = [activeNote(record as any, now), isLocal(record) ? '' : snapshotNote(record as any)].filter(Boolean);
        return {context: document.text + (notes.length ? '\n\n## Live chat\n' + notes.join('\n') : '') + (others.length ? '\n\n## Other handoffs waiting in this folder (tell the user; a new chat takes one by its key line)\n' + others.join('\n') : '')
          + (late ? '\n\n' + late : ''), document: document.path, ...(late ? {late} : {})};
      }
    }
    // `takeover` / `handoff`: hand off now whatever the cost rule says (ADR-0387). Open work goes with its task, as
    // above; the command itself is not a pending request. A chat resumed after an earlier handoff
    // locks again and points at the successor it already has (one record per session).
    if (MANUAL.test(prompt)) {
      const active = store?.active() ?? null;
      const values = calibration(store, root, platform);
      const open = active?.status === 'open' ? active : null;
      const remaining = open ? remainingCalls(open, values.calls_per_criterion, values.min_calls) : null;
      const decision = {...decideHandoff({context: state.context ?? 0, window: decisionWindow(root, platform, state.window ?? windowFor(null)), remaining, ...values}),
        choice: 'handoff' as const, reason: 'user' as const};
      const working = !!open && !!remaining;
      // A chat resumed after a handoff relocks on the record it has: no new document, no state block.
      if (summary && !state.stay) return ask('user', working ? open!.id : null);
      const done = performHandoff({from: state.successorOf, store, taskId: working ? open!.id : null, session: event.session, decision,
        workspace: found?.workspace ?? event.cwd, transcript: event.transcript, name: chatTitle(event, state), headless: headless(platform, state.entry),
        launch: options.launch, root, platform, finished: working ? null : open, ...opener(root, options, state, env, event.cwd)});
      if (!done.created && done.record.old_session === 'resumed') {
        done.record.old_session = 'archived';
        writeRecord(done.record, done.key);
      }
      state.handoff = done.key;
      releaseLock(root, digest([platform, event.session]));
      return {block: true, reason: handedOff(language(working ? open!.id : ''), done.record, done.record.prompt)};
    }
    // K-5: a prompt the user did not write (a background task's notification, another session's message) hands
    // off by the same rule: an agentic run goes on without the user. Skipping it let 68 such turns since
    // 01.12.2026 run at 200k+ (375 calls, 80.4M tokens read; ~15M from a 40k successor) and a chat idle for 2h
    // compact at 201k. The start the desktop app refused in such a turn (27.11.2026) is gone: the handoff clears
    // the chat in place (ADR-0429), and the pending message goes to the successor named as not the user's.
    if (!state.context || state.stay) return null;
    const active = store?.active() ?? null;
    const values = calibration(store, root, platform);
    if (!active || remainingCalls(active, values.calls_per_criterion) === 0) {
      const decision = decideHandoff({context: state.context, window: decisionWindow(root, platform, state.window ?? windowFor(null)), remaining: null,
        cold, write: priced(root, platform, state), summary, interactive: summary, reread: rereadOf(state, event.transcript), compaction: compactionPoint(root, platform), ...values});
      if (decision.choice !== 'handoff') return null;
      if (summary) return ask(decision.reason, null, prompt);
      const finished = active?.status === 'open' ? active : null;
      const done = performHandoff({from: state.successorOf, store, taskId: null, session: event.session, decision, workspace: found?.workspace ?? event.cwd,
        transcript: event.transcript, name: chatTitle(event, state), headless: headless(platform, state.entry), launch: options.launch,
        pending: prompt, root, platform, finished, ...opener(root, options, state, env, event.cwd)});
      if (!done.created && done.record.old_session === 'resumed') return null;
      state.handoff = done.key;
      releaseLock(root, digest([platform, event.session]));
      return {block: true, reason: handedOff(language(''), done.record, done.record.prompt)};
    }
    if (!store) return null;
    // A cache whose lifetime is not published (Gemini implicit caching) is never assumed cold.
    if (headless(platform, state.entry) || !state.context || !state.lastAt || lifetime === null || now - state.lastAt <= lifetime * 1000) return null;
    const task = active;
    if (!task || task.status !== 'open') return null;
    const decision = decideHandoff({context: state.context, window: decisionWindow(root, platform, state.window ?? windowFor(null)), cold: true, write: priced(root, platform, state),
      remaining: remainingCalls(task, values.calls_per_criterion, values.min_calls), reread: rereadOf(state, event.transcript), compaction: compactionPoint(root, platform), ...values});
    if (decision.choice !== 'handoff') return null;
    const done = performHandoff({from: state.successorOf, store, taskId: task.id, session: event.session, decision, workspace: found!.workspace,
      transcript: event.transcript, name: chatTitle(event, state), headless: false, pending: prompt, root, platform, ...opener(root, options, state, env, event.cwd)});
    if (!done.created && done.record.old_session === 'resumed') return null;
    state.handoff = done.key;
    releaseLock(root, digest([platform, event.session]));
    return {block: true, reason: handedOff(task.language, done.record, done.record.prompt)};
  } finally { store?.close(); }
}

// ---- working-tree write lock -------------------------------------------------------------------
// One writer per file (per tree for whole-tree git commands, ADR-0438) across sessions and platforms,
// for the length of a turn (ADR-0378): the
// lock goes when the holder's turn ends (Stop), is handed off or the holder stops sending events. Every
// event of the holder renews it for LOCK_TTL_MS; a shell command keeps it for LOCK_INFLIGHT_MS until
// its PostToolUse (Claude Code's longest Bash timeout), so a long test run keeps its tree. A released
// row stays with until=0 and names the last writer, which the holder's next prompt reports when it is
// another session. No model command is involved.
export const LOCK_TTL_MS = 2 * 60 * 1000;
export const LOCK_INFLIGHT_MS = 10 * 60 * 1000;
const LOCKS_TABLE = 'PRAGMA busy_timeout=15000; CREATE TABLE IF NOT EXISTS locks(tree TEXT PRIMARY KEY, holder TEXT NOT NULL, label TEXT NOT NULL, until INTEGER NOT NULL)';
const lockPath = (root: string) => join(root, 'state', 'write-locks-v1.sqlite3');
// Rows written before ADR-0378 ran 15 minutes from the last write and were never released at Stop: a
// session whose turn had ended still held its tree (live 27.11.2026, revision 1). The first open by
// this code puts their live rows on the heartbeat, `user_version` 1 marks the table as done. A live
// holder's next write takes the lock again.
function openLocks(db: DatabaseSync, now: number) {
  db.exec(LOCKS_TABLE);
  if (Number((db.prepare('PRAGMA user_version').get() as any).user_version) >= 1) return;
  transaction(db, () => {
    if (Number((db.prepare('PRAGMA user_version').get() as any).user_version) >= 1) return;
    db.prepare('UPDATE locks SET until=? WHERE until>?').run(now + LOCK_TTL_MS, now + LOCK_TTL_MS);
    db.exec('PRAGMA user_version=1');
  });
}
function withLocks<T>(root: string, use: (db: DatabaseSync) => T, fallback: T, now = Date.now()): T {
  if (!existsSync(lockPath(root))) return fallback;
  const db = new DatabaseSync(lockPath(root));
  try { openLocks(db, now); return use(db); } finally { db.close(); }
}
// A lock belongs to the git work tree that holds the write target (a file, ADR-0438), not the project
// workspace of device.yaml: sessions in separate worktrees of one repository (Claude Desktop
// `<repo>/.claude/worktrees/<name>`) no longer block each other, and a target outside any work tree
// (e.g. a memory file under ~/.claude) takes no lock (ADR-0352 revision 1). A worktree has a `.git`
// file, a main checkout a `.git` directory; plain fs checks, no git process.
export function workTree(target: string): string | null {
  for (let directory = resolve(target); ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return directory;
    if (dirname(directory) === directory) return null;
  }
}
// A lock row's key: the resolved path, case-folded where the file system ignores case.
const lockKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
// The key is the written file; a whole-tree command (commit, checkout, merge...) keys its work tree
// (ADR-0438). A file row waits for another holder's row on the file or on its tree; a tree row waits
// for any row of another holder in the tree. A file write also leaves its tree row as the tree's last
// writer (until=0 unless the holder has the tree locked), which `changedTrees` reads.
export type LockTarget = {key: string; tree: string};
function liveIn(db: DatabaseSync, tree: string, holder: string, now: number): string | null {
  const row = db.prepare('SELECT holder,label,until FROM locks WHERE tree=?').get(tree);
  if (row && row.holder !== holder && Number(row.until) > now) return String(row.label);
  const prefix = tree + (process.platform === 'win32' ? '\\' : '/');
  for (const file of db.prepare('SELECT tree,label FROM locks WHERE holder<>? AND until>? AND substr(tree,1,?)=?').all(holder, now, prefix.length, prefix) as any[]) {
    // A row inside a nested work tree (`.claude/worktrees/<name>`) belongs to that tree.
    const owner = workTree(String(file.tree));
    if (owner && lockKey(owner) === tree) return String(file.label);
  }
  return null;
}
// What a call locks (ADR-0438): a write tool its file; a shell line the trees its whole-tree git runs
// change and the files it writes; a write whose target cannot be told, the cwd's tree. Only targets
// inside a work tree; outside one (a memory file under ~/.claude) nothing.
const TREE_GIT = /^(?:commit|checkout|switch|merge|rebase|reset|stash|pull|cherry-pick|revert)$/;
export function lockTargets(event: HookEvent): LockTarget[] {
  const found: LockTarget[] = [];
  const file = (path: string) => { const tree = workTree(path); if (tree) found.push({key: path, tree}); };
  const whole = (path: string) => { const tree = workTree(path); if (tree) found.push({key: tree, tree}); };
  if (event.tool === 'write' || event.tool === 'delete') { if (event.path) file(resolve(event.cwd, event.path)); return found; }
  if (event.tool !== 'shell' || !event.command) return found;
  const reads = /^(?:list|show)$/;
  const runs = (words: Word[], at: number) => TREE_GIT.test(words[at]?.text.toLowerCase() ?? '')
    && !(words[at].text.toLowerCase() === 'stash' && reads.test(words[at + 1]?.text.toLowerCase() ?? ''));
  if (invoked(event.command).runs.some(words => { const at = gitIndex(words); return at !== undefined && runs(words, at); })) {
    const places = gitPlaces(event.command, event.cwd, runs);
    if (places) for (const place of places) whole(place.repo); else whole(event.cwd);
  }
  const candidate = shellTargets(event.command, event.cwd);
  if (candidate?.unresolved) whole(event.cwd);
  else for (const target of candidate?.targets ?? []) file(target);
  return found;
}
export function writeLock(root: string, target: string | LockTarget[], holder: string, label: string, now = Date.now(), ttl = LOCK_TTL_MS): string | null {
  const targets = (typeof target === 'string' ? [{key: target, tree: target}] : target)
    .map(item => ({key: lockKey(item.key), tree: lockKey(item.tree)}));
  if (!targets.length) return null;
  mkdirSync(join(root, 'state'), {recursive:true});
  const db = new DatabaseSync(lockPath(root));
  try {
    openLocks(db, now);
    // The holder's own locks with more than half their TTL left need no write (one commit per half TTL).
    if (targets.every(item => { const held = db.prepare('SELECT holder,until FROM locks WHERE tree=?').get(item.key);
      return held && held.holder === holder && Number(held.until) - now > ttl / 2; })) return null;
    return transaction(db, () => {
      for (const item of targets) {
        const row = db.prepare('SELECT holder,label,until FROM locks WHERE tree=?').get(item.key);
        if (row && row.holder !== holder && Number(row.until) > now) return String(row.label);
        const tree = item.key === item.tree ? liveIn(db, item.tree, holder, now)
          : (row => row && row.holder !== holder && Number(row.until) > now ? String(row.label) : null)(db.prepare('SELECT holder,label,until FROM locks WHERE tree=?').get(item.tree));
        if (tree) return tree;
      }
      for (const item of targets) {
        db.prepare('INSERT OR REPLACE INTO locks VALUES(?,?,?,?)').run(item.key, holder, label, now + ttl);
        if (item.key !== item.tree) db.prepare('INSERT INTO locks VALUES(?,?,?,0) ON CONFLICT(tree) DO UPDATE SET holder=excluded.holder,label=excluded.label,until=0 WHERE NOT (locks.holder=excluded.holder AND locks.until>?)')
          .run(item.tree, holder, label, now);
      }
      return null;
    });
  } finally { db.close(); }
}

// Heartbeat: the holder's live locks run `ttl` from now. Written only when less than half is left, or
// to shorten a shell command's longer hold once it finished (one commit per minute at most).
export function renewLocks(root: string, holder: string, now = Date.now(), ttl = LOCK_TTL_MS) {
  const target = now + ttl;
  withLocks(root, db => { db.prepare('UPDATE locks SET until=? WHERE holder=? AND until>? AND (until<? OR until>?)')
    .run(target, holder, now, target - ttl / 2, target); }, undefined, now);
}

// Trees another session wrote to after this session's turn ended, as "tree (writer)".
export function changedTrees(root: string, holder: string, trees: string[]): string[] {
  if (!trees.length) return [];
  return withLocks(root, db => trees.flatMap(tree => {
    const row = db.prepare('SELECT holder,label FROM locks WHERE tree=?').get(tree);
    return row && row.holder !== holder ? [tree + ' (' + String(row.label) + ')'] : [];
  }), [] as string[]);
}

// The live lock of another session on a work tree, as its label; null when free or held by `holder`.
export function lockedBy(root: string, tree: string, holder: string, now = Date.now()): string | null {
  return withLocks(root, db => liveIn(db, lockKey(tree), holder, now), null as string | null, now);
}

// ---- long commands in the background (ADR-0465) ---------------------------------------------------
// A Claude Code shell call starts its clock here; one whose run here took LONG_MS or more (median of the
// last runs) goes to the background with a note. The main chat only: a subagent is itself the parallel work.
function backgrounded(root: string, project: string, event: HookEvent, state: HookState, now: number): Outcome | null {
  if ((event.platform !== 'claude-code' && event.platform !== 'antigravity') || event.tool !== 'shell' || !event.command || !event.toolUseId) return null;
  state.shellAt = Object.fromEntries([...Object.entries(state.shellAt ?? {}), [event.toolUseId, now]].slice(-20));
  if (event.platform === 'antigravity') {
    if (event.name !== 'run_command' || event.args?.IsDaemon === true || Number(event.args?.WaitMsBeforeAsync) <= 500) return null;
    const expected = predicted(root, commandKey(project, event.command));
    if (expected === null || expected < LONG_MS) return null;
    state.carryTurn = [state.carryTurn, message('en', 'background', String(Math.round(expected / 1000)))].filter(Boolean).join('\n\n');
    return {input: {WaitMsBeforeAsync: 500}};
  }
  if (event.agent || event.args?.run_in_background === true || !/^(?:Bash|PowerShell)$/.test(event.name)) return null;
  const expected = predicted(root, commandKey(project, event.command));
  if (expected === null || expected < LONG_MS) return null;
  return {input: {...event.args, run_in_background: true}, context: message('en', 'background', String(Math.round(expected / 1000)))};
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

// The holder's turn ended (ADR-0378) or it was handed off (ADR-0367 revision 8): all of its locks go
// at once (files and trees, ADR-0438). The rows stay with until=0, a tree row as the tree's last
// writer. Returns the work trees it held.
export function releaseLock(root: string, holder: string): string[] {
  return withLocks(root, db => {
    const keys = db.prepare('SELECT tree FROM locks WHERE holder=? AND until>0').all(holder).map((row: any) => String(row.tree));
    if (keys.length) db.prepare('UPDATE locks SET until=0 WHERE holder=?').run(holder);
    return [...new Set(keys.map(key => { const tree = workTree(key); return tree ? lockKey(tree) : key; }))];
  }, [] as string[]);
}

// ---- record ----------------------------------------------------------------------------------
function git(cwd: string, args: string[]) {
  const result = spawnSync('git', args, {cwd, encoding:'utf8', windowsHide:true, timeout:10000});
  return result.status === 0 ? result.stdout.trim() : null;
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
// Complete lines appended since `offset`; a partial last line waits for the next read.
function appended(path: string, offset: number) {
  const size = statSync(path).size;
  if (size <= offset) return {lines: [] as string[], offset: size};
  const fd = openSync(path, 'r');
  const buffer = Buffer.alloc(size - offset);
  try { readSync(fd, buffer, 0, buffer.length, offset); } finally { closeSync(fd); }
  const text = buffer.toString('utf8');
  const whole = text.slice(0, text.lastIndexOf('\n') + 1);
  return {lines: whole.split('\n'), offset: offset + Buffer.byteLength(whole)};
}
// The chat title Claude Code writes into its transcript (`custom-title` entries, repeated as the chat
// goes on): the last one within the transcript's last megabyte.
export function transcriptTitle(path: string | undefined): string | undefined {
  if (!path || !existsSync(path)) return undefined;
  const {lines} = appended(path, Math.max(0, statSync(path).size - 1_048_576));
  for (const line of lines.reverse()) {
    const match = line.includes('"custom-title"') ? /"customTitle":("(?:[^"\\]|\\.)*")/.exec(line) : null;
    if (match) return JSON.parse(match[1]).trim() || undefined;
  }
  return undefined;
}
// The successor's name base (ADR-0426): Claude Code sends `session_title` with UserPromptSubmit and
// SessionStart, never with Stop, where the ceiling handoff runs (ADR-0417); live 30.11.2026 three such
// successors were named `devir_01`. The transcript's last title before the one kept from earlier events:
// live 01.12.2026 a forked side session's first prompt carried its parent's title, the app renamed it
// in the transcript, and its handoff took the parent's name.
const chatTitle = (event: HookEvent, state: HookState) => event.title || transcriptTitle(event.transcript) || state.title;
// Claude Code transcript (JSONL): assistant entries carry message.usage; one message can span lines.
export function transcriptUsage(path: string, offset: number, seen: string[]) {
  const read = appended(path, offset);
  let tokens = 0, context: number | null = null, model: string | null = null, ttl: number | null = null;
  // The first call in the lines read: a successor's base and cached prefix (ADR-0420).
  let first: BaseSample | null = null;
  // Context before each automatic compaction (`compact_boundary`) that came after a call of its turn: the
  // context grew into the platform's threshold. One before the turn's first call is not that threshold (K-5):
  // a chat idle for 2h compacted at 201,331 when a notification came, a fork at 278,347 on its first prompt,
  // a chat that ended a turn at 272,670 at the next prompt. Lines are read from a turn's start (Stop's offset).
  const compacted: number[] = [];
  let calls = 0;
  const ids = new Set(seen);
  for (const line of read.lines) {
    if (!line.trim()) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type === 'user' && !(Array.isArray(entry.message?.content) && entry.message.content.some((part: Bag) => part?.type === 'tool_result'))) calls = 0;
    if (entry?.type === 'system' && entry.subtype === 'compact_boundary' && entry.compactMetadata?.trigger === 'auto'
      && Number.isSafeInteger(entry.compactMetadata.preTokens) && calls > 0) compacted.push(entry.compactMetadata.preTokens);
    if (entry?.type === 'assistant' && entry.message?.usage) calls++;
    const usage = entry?.message?.usage;
    if (entry?.type !== 'assistant' || !usage || typeof usage !== 'object') continue;
    const id = String(entry.message.id ?? entry.uuid ?? '');
    if (typeof entry.message.model === 'string' && entry.message.model !== '<synthetic>') model = entry.message.model;
    const count = (key: string) => Number.isSafeInteger(usage[key]) && usage[key] > 0 ? usage[key] : 0;
    context = count('input_tokens') + count('cache_creation_input_tokens') + count('cache_read_input_tokens');
    first ??= {context, read: count('cache_read_input_tokens')};
    // Cache lifetime of the session: a 1h write marks the 1h cache, a 5m write the default one.
    if (Number(usage.cache_creation?.ephemeral_1h_input_tokens) > 0) ttl = 3600;
    else if (Number(usage.cache_creation?.ephemeral_5m_input_tokens) > 0) ttl = 300;
    if (id && ids.has(id)) continue;
    if (id) ids.add(id);
    tokens += context + count('output_tokens');
  }
  return {tokens, offset: read.offset, seen: [...ids].slice(-50), context, model, ttl, compacted, first};
}
// Antigravity transcript (`transcript_full.jsonl`, append-only; agy 1.5.16, live run 2026-11-26):
// each PLANNER_RESPONSE step carries `input_tokens` (the uncached part), `cache_read_tokens` and
// `output_tokens`; the prompt is the first two. Its final step is written before Stop. No cache write
// count and no lifetime are written, so the lifetime stays unknown. A shorter file was replaced: read again.
export function antigravityUsage(path: string, offset: number, seen: string[]) {
  const restart = statSync(path).size < offset;
  const read = appended(path, restart ? 0 : offset);
  let tokens = 0, context: number | null = null, model: string | null = null, first: BaseSample | null = null;
  const steps = new Set(restart ? [] : seen);
  for (const line of read.lines) {
    if (!line.trim()) continue;
    let entry: Bag;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'PLANNER_RESPONSE' || !Number.isSafeInteger(entry.input_tokens)) continue;
    const count = (key: string) => Number.isSafeInteger(entry[key]) && entry[key] > 0 ? entry[key] : 0;
    context = count('input_tokens') + count('cache_read_tokens');
    first ??= {context, read: count('cache_read_tokens')};
    if (typeof entry.model === 'string' && entry.model) model = entry.model;
    const step = Number.isSafeInteger(entry.step_index) ? String(entry.step_index) : '';
    if (step && steps.has(step)) continue;
    if (step) steps.add(step);
    tokens += context + count('output_tokens');
  }
  return {tokens, offset: read.offset, seen: [...steps].slice(-50), context, model, ttl: null as number | null, first};
}

// ---- context ---------------------------------------------------------------------------------
// The output language (`language`, tr|en) for a message outside a tool event: the matching project's,
// else the global `defaults` (the built-in `default` profile, as for a tool event outside any project).
function languageOf(root: string, cwd: string, env: Bag) {
  try { return loadProfile(root, findProject(root, cwd, env)?.project ?? 'default').policy?.language; }
  catch { return undefined; }
}
type Failure = {command: string; exit: number};
// A command whose exit code the platform had not written yet (Antigravity writes the transcript step
// a few milliseconds after PostToolUse); the next hook event of the session resolves it.
type Pending = {command: string; step: number; transcript: string};
// Loop budget counters (ADR-0358): calls and start of the user turn, calls since the last progress,
// working-tree states seen in this session and the gates already recorded in this turn.
type HookState = {question: boolean; approved: boolean; settings: boolean; prompt: string | null; promptText: string | null;
  offset: number; seen: string[]; failures: Record<string, Failure>; pending: Pending[];
  calls: number; idle: number; turnStart: number; trees: string[]; reported: string[]; model?: string;
  // Handoff (ADR-0367): platform entry point, last measured context, its window, time and cache
  // lifetime; the record key when this chat was handed off; the record this chat succeeded.
  entry?: string; context?: number; window?: number; lastAt?: number; ttl?: number; handoff?: string;
  successorOf?: string; successorDocument?: string; baseRecorded?: boolean; answering?: string;
  // ADR-0471: a successor's context when its first turn ended.
  settled?: number;
  // ADR-0478: how much reading the work back in took: the context before the successor's first write, its
  // first turn's end when that turn wrote nothing; 0 when it cannot be told (no exemption).
  reread?: number;
  // Claude Code: the open task went into this session's context with its first prompt (SessionStart is async).
  opened?: boolean;
  // ADR-0396: the project's environment contract (or its absence) went into this session's context.
  environed?: boolean;
  // ADR-0474: the external subagent note went into this session's context.
  delegated?: boolean;
  // ADR-0476: digests of Agent prompts already sent back once for the delegate command.
  // ADR-0484: new files of indexed folders written without a record, warned after the write.
  unindexed?: string[];
  // Write lock (ADR-0378): this session holds a lock (its events renew it); trees it held when its
  // turns ended, checked at the next prompt for another session's writes.
  locked?: boolean; watched?: string[];
  // ADR-0414: this turn searched connected tools for a capability (keyword ToolSearch or a server's discovery).
  searched?: boolean;
  // ADR-0493: step lines of other chats' `Senden:` blocks this turn's tool results carried.
  foreign?: string[];
  // ADR-0377: the first meaningful prompt was recorded, last liveness write, files and chats already
  // checked or reported, the chat title as label, the predecessor's topics taken over.
  topicFirst?: boolean; topicAt?: number; topicFiles?: string[]; topicWarned?: string[]; topicLabel?: string; topicInherited?: boolean;
  // ADR-0381: this turn's prompt reports a fault.
  diagnose?: boolean;
  // The working rules (ADR-0383) are in this session's context.
  ruled?: boolean;
  // ADR-0395: the chat scope anchor, the first meaningful prompt clipped.
  anchor?: string;
  // ADR-0417: transcript offset of the mid-turn context reads; tool calls since the wind-up note (set
  // while the turn is past the ceiling); the user kept this chat after a handoff ("continue here").
  live?: number; wrap?: number; stay?: boolean;
  // ADR-0426: the chat title from the last event that carried one (Stop carries none).
  title?: string;
  // ADR-0434: this chat was asked for its handoff state; the next Stop hands off with the block it wrote.
  summary?: {reason: Decision['reason']; prompt?: string; task: string | null};
  // ADR-0447: the choice question the last answer ended with, recorded with the next prompt; the
  // project memory went into this session's context (or was looked up and matched nothing).
  asked?: string; recalled?: boolean;
  // ADR-0537: the `Senden:` steps of the last answer that had them, until the user's next own prompt.
  steps?: string;
  // ADR-0463: Cursor's prompt hook cannot add context, so the notes wait for the turn's first postToolUse.
  // The session's notes (rules, task, scope, environments, memory, handoff) wait until delivered; the
  // turn's notes (tree change, diagnosis, question) last one turn.
  carry?: string; carryTurn?: string;
  // ADR-0465: start of each running shell call.
  shellAt?: Record<string, number>;
  // ADR-0473: the work folders whose work state document this chat updated (newest last).
  works?: string[]};
const EMPTY: HookState = {question:false, approved:false, settings:false, prompt:null, promptText:null, offset:0, seen:[], failures:{}, pending:[],
  calls:0, idle:0, turnStart:0, trees:[], reported:[]};
const fresh = (): HookState => ({...EMPTY, seen:[], failures:{}, pending:[], trees:[], reported:[]});
export const MAX_FAILURES = 50, MAX_TREES = 100;
function stateFile(root: string, event: HookEvent) {
  return join(root, 'state', 'hooks', digest([event.platform, event.session]).slice(0, 24) + '.json');
}
function readState(file: string): HookState {
  try { return {...fresh(), ...JSON.parse(readText(file))}; }
  catch { return fresh(); }
}
// Messages the platform sends as a prompt without the user (a background task finished, another
// session wrote): they open a turn but carry no user decision.
// Claude Code puts <system-reminder> blocks (worktree path, linked sessions) before the user's words and
// may wrap a notification in one (ADR-0466).
const REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+\s*/;
const userWords = (prompt: string) => prompt.trim().replace(REMINDERS, '');
const automated = (prompt: string) => AUTOMATED.test(prompt.trim().replace(/^<system-reminder>\s*(?=<)/, '')) || AUTOMATED.test(userWords(prompt));
// A new user turn: recompute what the user's words allow in this turn. An automated message keeps the
// last user prompt (the turn-end commit message, the scope quote: ADR-0466).
function turn(state: HookState, prompt: string, now: number) {
  if (!automated(prompt)) state.promptText = prompt.slice(0, 20000);
  state.prompt = digest(prompt); state.question = isQuestion(prompt); state.approved = approvalWord(prompt);
  state.settings = settingsRequest(prompt);
  state.calls = 0; state.idle = 0; state.turnStart = now; state.reported = []; state.searched = undefined; state.foreign = undefined;
  // The loop gate holds within a turn only (ADR-0358 revision 1): a user who changed something outside
  // the tree (a stored credential) and asks for a retry gets it. An automated message keeps them.
  // A fault report brings the root-cause note (ADR-0381, no lock: ADR-0422); an automated message keeps the turn's state.
  if (!automated(prompt)) {
    state.failures = {};
    state.diagnose = diagnosisTurn(prompt) || undefined;
  }
}

// ---- platform output -------------------------------------------------------------------------
export function render(platform: string, event: string, outcome: Outcome): string {
  const phase = PHASES[event] ?? 'other';
  const refused = outcome.decision === 'deny';
  if (platform === 'claude-code') {
    if (phase === 'pre' && refused)
      return JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'deny',
        permissionDecisionReason:outcome.reason}});
    if (phase === 'pre' && outcome.decision === 'ask')
      return JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'ask',
        permissionDecisionReason:outcome.reason}});
    // ADR-0465: no permission decision, so the call still meets the user's permission rules.
    if (phase === 'pre' && (outcome.input || outcome.context))
      return JSON.stringify({...(outcome.notice ? {systemMessage:outcome.notice} : {}), hookSpecificOutput:{hookEventName:'PreToolUse',
        ...(outcome.input ? {updatedInput:outcome.input} : {}), ...(outcome.context ? {additionalContext:outcome.context} : {})}});
    if (phase === 'stop' && outcome.block) return JSON.stringify({decision:'block', reason:outcome.reason});
    if (phase === 'prompt' && outcome.block) return JSON.stringify({decision:'block', reason:outcome.reason});
    if (phase === 'prompt' && outcome.context)
      return JSON.stringify({...(outcome.notice ? {systemMessage:outcome.notice} : {}),
        hookSpecificOutput:{hookEventName:'UserPromptSubmit', additionalContext:outcome.context}});
    if (outcome.notice) return JSON.stringify({systemMessage:outcome.notice});
    if (phase === 'post' && outcome.context)
      return JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse', additionalContext:outcome.context}});
    if (phase === 'start' && outcome.context)
      return JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart', additionalContext:outcome.context}});
    return '';
  }
  if (platform === 'cursor') {
    if (phase === 'pre')
      return JSON.stringify(refused ? {permission:'deny', user_message:outcome.reason, agent_message:outcome.reason} : {permission:'allow'});
    if (phase === 'prompt') return JSON.stringify(outcome.block ? {continue:false, user_message:outcome.reason} : {continue:true});
    if ((phase === 'start' || phase === 'post') && outcome.context) return JSON.stringify({additional_context:outcome.context});
    if (phase === 'stop' && outcome.block) return JSON.stringify({followup_message:outcome.reason});
    return '{}';
  }
  if (phase === 'pre') {
    if (refused) return JSON.stringify({decision:'deny', reason:outcome.reason});
    if (outcome.decision === 'ask') return JSON.stringify({decision:'force_ask', reason:outcome.reason});
    return JSON.stringify({decision:'allow', ...(outcome.input ? {overwrite:outcome.input} : {})});
  }
  if (phase === 'stop' && outcome.block) return JSON.stringify({decision:'continue', reason:outcome.reason});
  // PreInvocation / SessionStart (agy 1.5.18, live run 2026-11-26): `terminate` with an `errorMessage` step ends the
  // turn before the model call and shows the text to the user only (`-p`: stderr, exit 3); a
  // `systemMessage` step enters the model's context. A user-only notice (`user_markdown`) is not used:
  // the documented string form makes agy drop the hook output, and no form was seen by the user.
  if (phase === 'prompt' && outcome.block)
    return JSON.stringify({injectSteps:[{errorMessage:{userMessage:outcome.reason}}], terminationBehavior:'terminate'});
  if ((phase === 'prompt' || phase === 'start') && outcome.context) return JSON.stringify({injectSteps:[{systemMessage:{systemMessage:outcome.context}}]});
  return '{}';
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
    const task = store?.active() ?? null;
    return task ? taskContext(task) : null;
  } finally { if (!options.stores) store?.close(); }
}
// stores: a long-lived caller (hook-server.mts) keeps each project's store open across events.
// entry: the session's CLAUDE_CODE_ENTRYPOINT as the session itself sent it (hook-server.mts reads it
// from a request header Claude Code fills from the session's environment).
export type Options = {root?: string; env?: Bag; launch?: Launch; window?: number; now?: number; stores?: Map<string, Store>; entry?: string;
  // ADR-0374: opens the successor of an interactive chat; the entry points pass the real one, tests a stub.
  open?: Open;
  // ADR-0488: starts the turn-end branch sweep; by default a detached process, so the hook never waits on git.
  sweep?: (root: string, tree: string, target: string) => void;
  // ADR-0535: writes and sends the live record at a turn end; by default a detached process.
  live?: (root: string, input: LiveInput, env: Bag) => void};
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
    const context = [behaviorRules(env, languageOf(root, event.cwd, env)), projectRules(root, event.cwd, env), scope, roles, delegation, outcome.context].filter(Boolean).join('\n\n');
    if (context) return {...outcome, context};
  }
  return withViewable(platform, eventName, raw, options, outcome);
}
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
// Capability search before a capability gap (ADR-0414). A keyword ToolSearch or an MCP server's own
// discovery/listing call searches; a `select:` ToolSearch only loads tools already named. Live 29.11.2026
// the Jira chat loaded Atlassian tools by name, never called `discover` and sent the user to sign in.
const DISCOVERY = /(?:^|[_:])(?:discover|search_mcp_registry|list_connectors|suggest_connectors|session_connectors_status)$|^ListMcpResourcesTool$/;
export function capabilitySearch(event: HookEvent) {
  if (event.name === 'ToolSearch') return !/^\s*select:/i.test(String(event.args.query ?? ''));
  return DISCOVERY.test(event.name);
}
// An answer that leaves the user a sign-in or a manual step the agent claims it cannot do. The step is
// addressed to the user (imperative or second person: "giriş yapman gerekiyor", "yapıştır", "you need to
// sign in") or the agent says it has no access; the agent's own manual work ("elle yazdım", "oturum
// açarım"), a passive or past form ("elle kalır", "yapıştırdığın") is no gap. Live 01.12.2026: 66
// turned-back answers in the transcripts, most for such words, each repeating its `Senden:` block.
const YOU = String.raw`(?:ma(?:n|nız|lı\p{L}*)|ın(?:ız)?|ınca|abilir(?:sin|siniz)|[ıa]rsın(?:ız)?)?(?!\p{L})`;
const GAP = new RegExp([
  String.raw`giriş\s+yap` + YOU,String.raw`oturum\s+aç` + YOU, String.raw`yapıştır` + YOU,
  String.raw`(?<!\p{L})(?:elle|manuel)\s+\p{L}+(?:ma(?:n|nız|lı\p{L}*)|abilir(?:sin|siniz)|[ıiuü]n(?:[ıi]z)?|[ae]r?s[ıi]n(?:[ıi]z)?|[ıiuü]rs[ıiuü]n)(?!\p{L})`,
  String.raw`erişim(?:im|imiz)\s+(?:yok|bulunmuyor)`, String.raw`araç(?:ım|ımız)\s+yok`,
  String.raw`\byou(?:'ll| will| need to| must| have to| can| should)?\s+(?:\w+\s+){0,2}?(?:sign|log)[\s-]?in\b`,
  String.raw`^[\s>*_-]*(?:\d+[.)]\s*)?(?:please\s+)?(?:sign|log)[\s-]?in\b`, String.raw`\byou(?:'ll| will| need to| must| have to| can| should)?\s+(?:\w+\s+){0,3}?manually\b`,
  String.raw`\bI (?:have no|don't have|do not have) access\b`, String.raw`\bI can(?:not|'t) access\b`,
].join('|'), 'imu');
// The part of the answer handed to the user: its `Senden:` block, else its closing two paragraphs (as `awaited` reads them).
function handed(answer: string) {
  const lines = answer.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').trim().split('\n');
  const block = lines.findLastIndex(line => SENDEN.test(line));
  return block >= 0 ? lines.slice(block).join('\n') : lines.join('\n').split(/\n\s*\n/).slice(-2).join('\n');
}
// ADR-0537: the step lines under the answer's last `Senden:` header, joined and clipped; null without one.
export function shownSteps(answer: string) {
  const lines = answer.trim().split('\n'), block = lines.findLastIndex(line => SENDEN.test(line));
  if (block < 0) return null;
  const steps = [lines[block].replace(SENDEN, ''), ...lines.slice(block + 1)].map(line => line.trim()).filter(Boolean);
  return steps.length ? steps.join(' ').slice(0, 300) : null;
}
export function capabilityGap(answer: string | undefined) {
  return !!answer && awaited(answer) !== null && GAP.test(handed(answer));
}
// ADR-0482: an answer that asks leave for work the agent can do ("yapayım mı?", "İstersen …", "onay verirsen",
// "want me to", a recommended option list). Measured 2026-11-27..12-07: 10-16% of turns, against 3-5% before.
const LEAVE = /(?<!\p{L})[İIiı]sterse(?:n|niz)(?!\p{L})|(?<!\p{L})[İIiı]ster mis(?:in|iniz)(?!\p{L})|\p{L}(?:ayım|eyim)\s+m[ıi](?!\p{L})|(?<!\p{L})onay(?:\s+ver|lars)\p{L}*|\b(?:shall|should) I\b|\b(?:want|would you like) me to\b/iu;
// ADR-0538: opening a new chat is the user's step: the app refuses start_session and its card in a turn a hook
// re-opened (live 15.12.2026), so a Stop that continues such an answer only wastes a turn. Every Stop re-prompt checks it.
const USER_ONLY = /(?<!\p{L})(?:yeni|ayrı|yan)\s+(?:bir\s+)?(?:sohbet|oturum)|(?<!\p{L})sohbet(?:i|te)?\s+(?:aç|başlat)|\b(?:new|separate|side)\s+(?:chat|session)\b/iu;
const userOnly = (answer: string | undefined) => !!answer && USER_ONLY.test(handed(answer));
export function leaveAsk(answer: string | undefined) {
  if (!answer) return false;
  // A quoted phrase names an ask, it does not make one (live 07.12.2026: 'answer "yapayım mı?" diye biterse').
  return awaited(answer) === 'karar bekliyor' || LEAVE.test(handed(answer).replace(/"[^"\n]*"|“[^”\n]*”/g, ''));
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
  const wrapped = state.wrap;
  if (event.phase === 'stop') state.wrap = undefined;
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
        let merge = false;
        try { merge = loadProfile(root, findProject(root, record.tree, env)?.project ?? 'default').policy?.archive?.merge !== false; }
        catch (error) { console.error('orkestra delivery: ' + (error instanceof Error ? error.message : String(error))); }
        if (merge) deliverToMain(record.tree, {label, session: event.session, root, push: pushAllowedFor(root, record.tree, env)});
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
  // ADR-0493: a tool result carrying another chat's `Senden:` block; reads of this chat's own chain do not count.
  if (event.phase === 'post' && !event.agent)
    state.foreign = noteForeign(state.foreign, event.output ?? responseText(raw.tool_response ?? raw.result),
      JSON.stringify(event.args ?? {}) + (event.command ?? ''), () => chainIds(event.session, state.successorDocument));
  // Read comes for the viewable copy (ADR-0409, `handle`) and the work state document (ADR-0473); it moves no counter.
  if (event.phase === 'post' && isReadTool(event.name)) { noteRead(root, env, event, state); save(); return {}; }
  // ADR-0537: a session started in a folder under a trusted one opens without the trust question.
  if (platform === 'claude-code' && event.phase === 'pre' && event.name === 'mcp__ccd_session__start_session' && typeof event.args?.cwd === 'string')
    try { inheritTrust(event.args.cwd); } catch {}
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
      const latest = transcriptUsage(event.transcript, state.offset, state.seen);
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
      // Info question (ADR-0392): a short answer, every question turn; one line, after the other notes.
      const brief = state.question ? message(languageOf(root, event.cwd, env), 'question_rule') : null;
      // ADR-0537: a turn a notification opened rewrote the last answer's `Senden:` steps (live 15.12.2026, RNV
      // `54ca1dfc`: a failed background command); the user's own prompt ends the reminder.
      if (!automated(event.prompt ?? '')) state.steps = undefined;
      const shown = state.steps ? message('en', 'shown_steps', state.steps) : null;
      // ADR-0501: the index of the live ledger entries, once per session; Claude Code's memory files of this
      // folder move into the ledgers first. A successor's handoff carries the topic's decisions: it gets the
      // personal ones only.
      let remembered: string | null = null;
      if (!state.recalled && env.ORKESTRA_MEMORY !== '0' && !automated(event.prompt ?? '')) {
        state.recalled = true;
        try {
          const home = env.USERPROFILE || env.HOME, claudeDir = env.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '');
          if (platform === 'claude-code' && claudeDir) importClaudeMemory(root, claudeDir, event.cwd, now);
          // ADR-0516: a successor skips the project ledgers only when its document carries them (the work state's
          // decisions); 131 of 177 documents without a state block had no work state, so those successors saw none.
          const carried = (handed?.context ?? '').includes('### Decisions (live entries');
          const entries = decisionIndex(root, event.cwd, !successorKey(event.prompt) || !carried);
          remembered = entries ? message('en', 'project_memory', entries) : null;
        } catch (error) { console.error('orkestra project memory: ' + (error instanceof Error ? error.message : String(error))); }
      }
      if (platform === 'cursor') {
        state.carry = [state.carry, rules, opening, anchored, environments, delegation, remembered, handed?.context].filter(Boolean).join('\n\n') || undefined;
        state.carryTurn = [notice, diagnosis, errors, brief, shown].filter(Boolean).join('\n\n') || undefined;
        return topic?.notice ? {notice: topic.notice} : {};
      }
      const compose = (handoff: string | undefined) => [rules, opening, anchored, environments, delegation, remembered, handoff, notice, diagnosis, errors, brief, shown].filter(Boolean).join('\n\n');
      let context = compose(handed?.context);
      // ADR-0472: a document that would push the context past the hook limit goes by path; the successor reads it once.
      if (platform === 'claude-code' && handed?.document && context.length > HOOK_CONTEXT_CHARS) context = compose(message('en', 'handoff_document', handed.document) + (handed.late ? '\n\n' + handed.late : ''));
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
  // ADR-0414: a turn that leaves the user a sign-in or manual step without searching connected tools
  // continues once with the search rule; the turn is not over, so nothing below (branch archive) runs.
  if (event.phase === 'pre' && capabilitySearch(event)) state.searched = true;
  // ADR-0538: no Stop re-prompt for an answer that leaves the user the opening of a new chat.
  const reprompt = event.phase === 'stop' && !event.repeat && !userOnly(event.message);
  if (reprompt && !state.searched && capabilityGap(event.message)) {
    // The turn goes on, so a wind-up stays for its next Stop (live 01.12.2026: forgotten here, the
    // repeated Stop handed nothing off and the user's next request was handed off unanswered).
    state.wrap = wrapped;
    save();
    return {block: true, reason: message('en', 'search_tools_first')};
  }
  // ADR-0493: an answer whose `Senden:` block repeats another chat's steps goes on once to move them into the body.
  const foreign = reprompt ? foreignAsks(event.message, state.foreign) : [];
  if (foreign.length) {
    state.wrap = wrapped;
    save();
    return {block: true, reason: message('en', 'foreign_asks', foreign.slice(0, 3).map(line => '«' + line.slice(0, 120) + '»').join(', '))};
  }
  // ADR-0482, ADR-0483: an answer that ends asking leave goes on once; the model judges whether the user asked
  // for a plan (the answer stands) or for work (do it now). A question turn ends as it is.
  if (reprompt && state.prompt && !state.question && leaveAsk(event.message)) {
    state.wrap = wrapped;
    save();
    return {block: true, reason: message('en', 'no_leave_ask')};
  }
  const found = findProject(root, event.cwd, env);
  const project = found?.project ?? 'default';
  const workspace = found?.workspace ?? event.cwd;
  const store = found ? openStore(root, platform, project, options.stores) : null;
  try {
    let task = store?.active() ?? null;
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
      const owners = [...new Set((places ?? []).map(place => findProject(root, place.repo, env)?.project ?? project))];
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
        const refused = largeReadRefusal(root, event, profile.policy);
        if (refused) return {decision:'deny', reason:refused};
      }
      // Work package gate (ADR-0470): an Agent call that names a large source of the project's profile carries a narrow package.
      if ((platform === 'claude-code' || platform === 'antigravity') && !context.model && isAgentTool(event.name)) {
        const refused = agentInputRefusal(event.args, profile.policy, event.cwd, root, now);
        if (refused) return {decision:'deny', reason:message('en', 'agent_inputs', refused)};
      }
      // ADR-0476: the choice of a Claude subagent is where external work is lost; a general-purpose call
      // while a provider has quota left is sent back with the delegate command and the quota (ADR-0486). Named
      // agents, Explore and `Document:` reads (ADR-0473) keep their own path.
      if (platform === 'claude-code' && !event.agent && isAgentTool(event.name)) {
        const redirect = delegateRedirect(root, event.args, now);
        if (redirect) return {decision:'deny', reason:redirect};
      }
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
      const input = bounded ? {input: {...(moved?.input ?? event.args), command: bounded}} : {};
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
