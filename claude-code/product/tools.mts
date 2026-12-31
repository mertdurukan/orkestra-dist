// Blocked tools (ADR-0481): tool groups every Claude Code session on this computer leaves out of the
// prompt, by `permissions.deny` in the user settings (`<claudeDir>/settings.json`). A denied MCP server
// loses its tool definitions and its instructions; a denied built-in tool leaves the tool list (new
// session measured 06.12.2026: none of the groups below appeared, prefix 56,039 -> 48,075 tokens).
// The default list is here; the user's own choices (`tools on|off`) live in `<root>/state/tools.json`,
// so the session-start sync keeps them and `tools default` is the one way back to the default list.
// A group's skills whose tools it blocks are set to "off" in `skillOverrides` (a deny rule does not take a
// skill out of the listing; measured 06.12.2026). Deny rules and skill overrides Orkestra does not manage
// (the user's own) are never touched.
import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {atomicWrite} from './lean.mts';
import {loadProfile} from './policy.mts';

// Name -> deny rules. The desktop app and the terminal name a claude.ai connector differently, so both
// names are listed. The Claude Docs connector is named in the app by its claude.ai id (assumption: the
// same id on every account; a rule for a missing server does nothing).
export const DEFAULT_BLOCKED: Record<string, string[]> = {
  artifacts: ['Artifact', 'mcp__claude-artifacts'],
  workflow: ['Workflow'],
  designsync: ['DesignSync'],
  browser: ['mcp__Claude_Browser'],
  docs: ['mcp__1a59c906-04da-521d-bda7-7f71b9f9e01c', 'mcp__claude_ai_Claude_Docs'],
  context7: ['mcp__context7'],
  atlassian: ['mcp__atlassian', 'mcp__claude_ai_Atlassian_MCP'],
  visualize: ['mcp__visualize'],
  'computer-use': ['mcp__computer-use'],
  chrome: ['mcp__claude-in-chrome'],
  // ADR-0613: tools that only suggest installing plugins or skills, and the self-paced wake-up (29.12.2026, every project).
  suggestions: ['SuggestPluginInstall', 'SearchPlugins', 'SuggestSkills'],
  wakeup: ['ScheduleWakeup'],
};
// Name -> skills that only serve the group's tools; they leave the listing while the group is blocked. The app's
// `anthropic-skills:*` ones are not here: `skillOverrides` does not reach them (ADR-0581).
export const GROUP_SKILLS: Record<string, string[]> = {
  artifacts: ['artifact-design', 'artifact-diagramming', 'artifact-capabilities'],
  workflow: ['workflow-authoring'],
};
const ALIASES: Record<string, string> = {aç: 'on', ac: 'on', kapat: 'off', varsayılan: 'default', varsayilan: 'default', liste: 'status', durum: 'status'};

type Choices = {enabled: string[]; blocked: string[]};
const readJson = (file: string) => existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
const unique = (items: string[]) => [...new Set(items)];
const rules = (name: string) => DEFAULT_BLOCKED[name] ?? [name];

function loadChoices(file: string): Choices {
  const data = readJson(file);
  const list = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  return {enabled: list(data.enabled).filter(name => name in DEFAULT_BLOCKED), blocked: list(data.blocked)};
}
// The deny list the choices call for: the user's own rules stay, the managed ones follow the choices.
export function plan(deny: string[], choices: Choices, managedBefore: string[] = []) {
  const managed = new Set([...Object.values(DEFAULT_BLOCKED).flat(), ...choices.blocked, ...managedBefore]);
  const want = [...Object.keys(DEFAULT_BLOCKED).filter(name => !choices.enabled.includes(name)).flatMap(rules), ...choices.blocked];
  return unique([...deny.filter(rule => !managed.has(rule)), ...want]);
}

// The skill overrides the choices call for: a blocked group's skills are "off", an open group's are left out.
export function skillPlan(overrides: Record<string, string>, choices: Choices) {
  const next = {...overrides};
  for (const [name, skills] of Object.entries(GROUP_SKILLS)) for (const skill of skills) {
    if (choices.enabled.includes(name)) { if (next[skill] === 'off') delete next[skill]; } else next[skill] = 'off';
  }
  return next;
}

// Session start: the deny list follows the default list and the user's choices; written only when it differs.
export function syncBlockedTools(root: string, claudeDir: string, apply = false, managedBefore: string[] = []) {
  const file = join(claudeDir, 'settings.json'), choicesFile = join(root, 'state', 'tools.json');
  const settings = readJson(file);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid Claude settings: ' + file);
  const deny: string[] = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : [];
  const choices = loadChoices(choicesFile);
  // ADR-0613: `defaults.claude.computer_use on` (ADR-0540) keeps its group open; before, every session start blocked it again.
  let open = false;
  try { open = loadProfile(root, 'default').policy?.claude?.computer_use === 'on'; } catch { /* no profile: the default list */ }
  if (open && !choices.enabled.includes('computer-use')) choices.enabled.push('computer-use');
  const next = plan(deny, choices, managedBefore);
  const overrides = settings.skillOverrides && typeof settings.skillOverrides === 'object' ? settings.skillOverrides : {};
  const skills = skillPlan(overrides, choices);
  const changed = JSON.stringify(next) !== JSON.stringify(deny) || JSON.stringify(skills) !== JSON.stringify(overrides);
  if (apply && changed) atomicWrite(file, JSON.stringify({...settings, permissions: {...settings.permissions, deny: next}, skillOverrides: skills}, null, 2) + '\n');
  return {file, changed, deny: next, skillOverrides: skills, choices};
}

// `orkestra tools [status] | tools on|off NAME... | tools default`; Turkish words (aç, kapat, varsayılan) too.
export function toolsCommand(root: string, claudeDir: string, action = 'status', names: string[] = []) {
  action = ALIASES[action] ?? action;
  const choicesFile = join(root, 'state', 'tools.json');
  const choices = loadChoices(choicesFile);
  const state = () => {
    const {deny} = syncBlockedTools(root, claudeDir, false);
    return {blocked: [...Object.keys(DEFAULT_BLOCKED).filter(name => rules(name).every(rule => deny.includes(rule))), ...choices.blocked],
      open: Object.keys(DEFAULT_BLOCKED).filter(name => choices.enabled.includes(name)),
      default: Object.keys(DEFAULT_BLOCKED)};
  };
  if (action === 'status') return state();
  if (!['on', 'off', 'default'].includes(action)) throw new Error('tools [status] | tools on|off NAME... | tools default');
  if (action !== 'default' && !names.length) throw new Error('tools ' + action + ' needs a name: ' + Object.keys(DEFAULT_BLOCKED).join(', ') + ' or a tool/server rule');
  const managedBefore = [...choices.blocked];
  if (action === 'default') { choices.enabled = []; choices.blocked = []; }
  for (const name of names) {
    const known = name in DEFAULT_BLOCKED;
    if (action === 'on') {
      if (known) choices.enabled = unique([...choices.enabled, name]);
      else { choices.blocked = choices.blocked.filter(rule => rule !== name); managedBefore.push(name); }
    } else {
      if (known) choices.enabled = choices.enabled.filter(item => item !== name);
      else choices.blocked = unique([...choices.blocked, name]);
    }
  }
  atomicWrite(choicesFile, JSON.stringify(choices, null, 2) + '\n');
  syncBlockedTools(root, claudeDir, true, managedBefore);
  return {...state(), note: action === 'off' || action === 'default'
    ? 'Engel hemen geçerli; açık oturumlarda da araç kalkar.'
    : 'Yeni oturumda kesin geçerli; açık oturumlar aracı yeniden açılınca görür. Tarayıcı ve bilgisayar kontrolü için Ayarlar\'daki anahtar da açık olmalı.'};
}
