// One hook call as Orkestra reads it: the event shape for the three platforms and what their transcripts
// add to it (context, usage, exit code, title).
import {closeSync, existsSync, openSync, readFileSync, readSync, statSync} from 'node:fs';
import {PLATFORMS, readText} from './state.mts';
import {type BaseSample} from './handoff.mts';
import {withEffort} from './model-guard.mts';
import {PHASES, type Phase} from './hook-platform.mts';

export type Bag = Record<string, any>;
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
const SHELL = /^(bash|powershell|shell|run_command|run_shell_command|execute_command)$/i;
const WRITE = /^(write|edit|edit_file|multiedit|notebookedit|write_to_file|replace_file_content|multi_replace_file_content|write_file|replace)$/i;
export const pick = (value: Bag | undefined, keys: string[]) => {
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
    exitCode: failed ? exitOf(raw.error ?? raw.error_message) : phase === 'post' && platform !== 'antigravity' && !backgroundId ? 0 : undefined};
}
// A drive in URI path form (`/C:/Mert/x`, `/c:/`) as a Windows path (`C:/Mert/x`).
function uriDrive(value: unknown) {
  return typeof value === 'string' ? value.replace(/^\/([a-z]:)(?=[\\/]|$)/i, (_, drive: string) => drive.toUpperCase()) : value;
}
// Cursor names the model by its slug (`composer-2.5`, `claude-opus-5-6-high`); a context choice the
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

// Readers that take a path argument but never write.
const READ_TOOL = /^(read|glob|grep|ls|view|view_file|list_dir|read_file|read_many_files|list_files|list_directory|search|find|find_by_name|codebase_search|grep_search|file_search|semantic_search|notebookread|view_code_item|read_url_content|webfetch|websearch|toolsearch|todowrite|task|agent|skill|bashoutput|killshell|read_lints)$/i;
// A reader by name: a read verb first (`view_file_outline`, `getFileInfo`, `searchFiles`) and no write verb.
const READ_VERB = /^(?:read|view|list|get|search|find|grep|glob|lookup|inspect|show|describe|query|lsp)(?:[_\-.]|[A-Z]|$)/;
export const reader = (leaf: string) => READ_TOOL.test(leaf) || READ_VERB.test(leaf.charAt(0).toLowerCase() + leaf.slice(1)) && !MCP_WRITE.test(leaf)
  || /^lsp$/i.test(leaf);
export const MCP_WRITE = /(write|edit|create|move|delete|patch|replace|append|rename|copy|mkdir|update|insert|save|remove|overwrite|truncate)/i;
export const clip = (text: string, max: number) => text.length > max ? text.slice(0, max - 3) + '...' : text;
// Complete lines appended since `offset`; a partial last line waits for the next read.
export function appended(path: string, offset: number) {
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
