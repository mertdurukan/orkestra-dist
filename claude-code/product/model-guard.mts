// Model defaults and ceilings (ADR-0403): the profile's `allowed_models` and `models` are set on the
// platform (Claude Code user settings), enforced on every tool call and compared by doctor.
// Claude Code 2.1.332 live run (28.11.2026): PreToolUse carries the calling agent's `effort.level` and,
// inside a subagent, `agent_id`; the Agent call carries `tool_input.model` and `tool_input.effort`; the
// answering model is in the transcript (`subagents/agent-<id>.jsonl` for a subagent); `model`,
// `modelSettings.<id>.effortLevel` and `env.CLAUDE_CODE_SUBAGENT_MODEL/EFFORT` set the defaults.
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {EFFORTS, loadProfile} from './policy.mts';
import {modelAllowed} from './state.mts';
import {renameWithRetry} from './fsutil.mts';

type Bag = Record<string, any>;
// An Agent `model` alias names the newest model of its family: it passes when the list holds one of them.
const ALIAS = /^(opus|sonnet|haiku|fable)$/i;
const AGY_ALIAS = /^(flash_lite|flash|pro)$/i;
export function subagentAllowed(allowed: unknown, model: string) {
  if (model === 'inherit' || !Array.isArray(allowed) || !allowed.length) return true;
  if (ALIAS.test(model)) return allowed.some(item => typeof item === 'string' && item.startsWith('claude-' + model.toLowerCase() + '-'));
  if (AGY_ALIAS.test(model)) {
    const needle = model.toLowerCase().replace('_', '-');
    return allowed.some(item => typeof item === 'string' && item.toLowerCase().includes(needle));
  }
  return modelAllowed(allowed, model);
}
export const effortAbove = (effort: unknown, ceiling: unknown) => typeof effort === 'string' && typeof ceiling === 'string'
  && EFFORTS.includes(ceiling) && EFFORTS.indexOf(effort) > EFFORTS.indexOf(ceiling);

// The last assistant entry's model, read from the transcript's tail (no full read on every tool call).
const TAIL = 128 * 1024;
export function answeringModel(transcript: string | undefined, agent?: string): string | null {
  if (!transcript) return null;
  const path = agent ? join(transcript.replace(/\.jsonl$/i, ''), 'subagents', 'agent-' + agent + '.jsonl') : transcript;
  if (!existsSync(path)) return null;
  const size = statSync(path).size, start = Math.max(0, size - TAIL), buffer = Buffer.alloc(size - start);
  const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  const lines = buffer.toString('utf8').split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!lines[index].includes('"type":"assistant"')) continue;
    try {
      const entry = JSON.parse(lines[index]);
      const model = entry?.message?.model ?? entry?.requestedModel;
      if (entry?.type === 'assistant' && typeof model === 'string' && model && model !== '<synthetic>') return model;
    } catch { /* a line cut by the tail window or still being written */ }
  }
  return null;
}

export type ModelEvent = {platform: string; name: string; args?: Bag; model?: string; effort?: string; agent?: string; transcript?: string};
// The refusal for a tool call whose agent runs outside the profile, or an Agent call that asks for it.
export function modelRefusal(event: ModelEvent, policy: Bag | undefined): {key: string; arg: string} | null {
  const allowed = policy?.allowed_models, ceiling = policy?.models?.['claude-code']?.effort;
  const listed = Array.isArray(allowed) ? allowed.filter(item => typeof item === 'string') : [];
  // ADR-0536: in Claude Code only the user sets the main chat's model and effort (/model, /effort, the picker),
  // so the ceiling and the list hold only what the model picks: subagents and Agent calls.
  const userChoice = event.platform === 'claude-code' && !event.agent;
  if (event.platform === 'claude-code') {
    if (!userChoice && effortAbove(event.effort, ceiling)) return {key: 'effort_denied', arg: JSON.stringify({effort: event.effort, ceiling, agent: !!event.agent})};
    if (event.name === 'Agent' || event.name === 'Task') {
      const model = event.args?.model, effort = event.args?.effort;
      if (typeof model === 'string' && model && !subagentAllowed(allowed, model))
        return {key: 'subagent_model_denied', arg: JSON.stringify({model, allowed: listed})};
      if (effortAbove(effort, ceiling)) return {key: 'subagent_effort_denied', arg: JSON.stringify({effort, ceiling})};
    }
  }
  if (event.platform === 'antigravity' && event.name === 'invoke_subagent') {
    const model = event.args?.Model;
    if (typeof model === 'string' && model && !subagentAllowed(allowed, model))
      return {key: 'subagent_model_denied', arg: JSON.stringify({model, allowed: listed})};
  }
  if (!listed.length || userChoice) return null;
  const model = event.platform === 'claude-code' ? answeringModel(event.transcript, event.agent) : event.model;
  if (model && !modelAllowed(allowed, model) && !(event.platform === 'cursor' && cursorFamilyAllowed(listed, model)))
    return {key: 'model_denied', arg: JSON.stringify({model, allowed: listed, agent: !!event.agent})};
  return null;
}
// ADR-0543: Cursor 2026.12.14 in agent mode names an effort model by its family alone (`gemini-4-neon` for
// `--model gemini-4-neon-medium`) with no `model_params`; the effort is unseen, so a listed effort of that family passes.
function cursorFamilyAllowed(listed: string[], model: string) {
  const family = model.replace(/\[[^\]]*\]$/, '');
  return listed.some(item => item.startsWith(family + '-') && EFFORTS.includes(item.slice(family.length + 1)));
}

// Claude Code user settings the `defaults` profile sets: each change as `field: old → new`.
export function claudeModelPlan(policy: Bag | undefined, settings: Bag): {changes: string[]; next: Bag} {
  const want = policy?.models?.['claude-code'] ?? {};
  const next: Bag = structuredClone(settings), changes: string[] = [];
  const set = (label: string, current: unknown, value: unknown, apply: () => void) => {
    if (typeof value !== 'string' || current === value) return;
    changes.push(label + ': ' + (current ?? '—') + ' → ' + value);
    apply();
  };
  set('model', next.model, want.model, () => { next.model = want.model; });
  const id = typeof next.model === 'string' ? next.model : undefined;
  if (id) set('modelSettings.' + id + '.effortLevel', next.modelSettings?.[id]?.effortLevel, want.effort,
    () => { next.modelSettings = {...next.modelSettings, [id]: {...next.modelSettings?.[id], effortLevel: want.effort}}; });
  set('env.CLAUDE_CODE_SUBAGENT_MODEL', next.env?.CLAUDE_CODE_SUBAGENT_MODEL, want.subagent_model,
    () => { next.env = {...next.env, CLAUDE_CODE_SUBAGENT_MODEL: want.subagent_model}; });
  set('env.CLAUDE_CODE_SUBAGENT_EFFORT', next.env?.CLAUDE_CODE_SUBAGENT_EFFORT, want.effort,
    () => { next.env = {...next.env, CLAUDE_CODE_SUBAGENT_EFFORT: want.effort}; });
  return {changes, next};
}

// Compare (and with `apply` write) `<claudeDir>/settings.json` against the `defaults` profile. Claude
// Code reads the file at session start, so a change counts from the next session.
export function syncClaudeSettings(root: string, claudeDir: string, apply = false) {
  const file = join(claudeDir, 'settings.json');
  const policy = loadProfile(root, 'default').policy;
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid Claude settings: ' + file);
  const plan = claudeModelPlan(policy, settings);
  if (apply && plan.changes.length) {
    mkdirSync(dirname(file), {recursive: true});
    const temporary = file + '.' + process.pid + '.tmp';
    writeFileSync(temporary, JSON.stringify(plan.next, null, 2) + '\n');
    renameWithRetry(temporary, file);
  }
  return {file, changes: plan.changes};
}

// ADR-0539: Claude Code features that spend tokens unasked are off in the user settings: prompt suggestions (a forked
// call after every turn; the env switch wins over every other source) and computer use (its tools). ADR-0540: the
// `claude` profile section turns one back on (`on`); then the keys Orkestra wrote are taken back. Returns what differs.
export const SKILL_CHARS = 200;
export function quietClaude(claudeDir: string, apply = false, want: Bag = {}) {
  const file = join(claudeDir, 'settings.json');
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid Claude settings: ' + file);
  const changes: string[] = [], next = structuredClone(settings);
  const env = {...settings.env}, deny: unknown[] = [...(settings.permissions?.deny ?? [])];
  const suggestOff = settings.promptSuggestionEnabled === false || env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION === 'false';
  if (want.prompt_suggestion === 'on') {
    if (suggestOff) changes.push('prompt suggestion kapalı, ayar açık istiyor');
    if (settings.promptSuggestionEnabled === false) delete next.promptSuggestionEnabled;
    if (env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION === 'false') delete env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION;
  } else {
    if (settings.promptSuggestionEnabled !== false || env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION !== 'false') changes.push('prompt suggestion açık');
    next.promptSuggestionEnabled = false;
    env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = 'false';
  }
  const at = deny.indexOf('mcp__computer-use');
  if (want.computer_use === 'on') {
    if (at >= 0) { changes.push('computer use kapalı, ayar açık istiyor'); deny.splice(at, 1); }
  } else if (at < 0) { changes.push('computer use açık'); deny.push('mcp__computer-use'); }
  // ADR-0613: each skill's listing description is cut to SKILL_CHARS (29.12.2026); `skill_descriptions: on` keeps them whole.
  const cut = settings.skillListingMaxDescChars;
  if (want.skill_descriptions === 'on') {
    if (cut === SKILL_CHARS) { changes.push('skill açıklamaları kısaltılmış, ayar tam istiyor'); delete next.skillListingMaxDescChars; }
  } else if (typeof cut !== 'number' || cut > SKILL_CHARS) { changes.push('skill açıklamaları ' + SKILL_CHARS + ' karakterle sınırlı değil'); next.skillListingMaxDescChars = SKILL_CHARS; }
  if (apply && changes.length) {
    next.env = env;
    next.permissions = {...settings.permissions, deny};
    mkdirSync(dirname(file), {recursive: true});
    const temporary = file + '.' + process.pid + '.tmp';
    writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n');
    renameWithRetry(temporary, file);
  }
  return {file, changes};
}

// Cursor keeps one model for every project in its CLI configuration; doctor compares it, never writes it.
export function cursorModel(home: string): string | null {
  const file = join(home, '.cursor', 'cli-config.json');
  if (!existsSync(file)) return null;
  try {
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const id = config?.selectedModel?.modelId ?? config?.model?.modelId;
    if (typeof id !== 'string' || !id) return null;
    return withEffort(id, config?.selectedModel?.parameters);
  } catch { return null; }
}
// ADR-0506, ADR-0543: Cursor keeps a model with efforts as its family and a `reasoning_effort` parameter
// (CLI config `parameters`, hook payload `model_params`); the listed id joins them.
export function withEffort(id: string, params: unknown) {
  const effort = Array.isArray(params) ? params.find((entry: any) => entry?.id === 'reasoning_effort')?.value : undefined;
  return typeof effort === 'string' && /^[a-z]+$/i.test(effort) && !id.endsWith('-' + effort) ? `${id}-${effort}` : id;
}
