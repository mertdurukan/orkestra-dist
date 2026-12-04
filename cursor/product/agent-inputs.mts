// Work package gate (ADR-0470, K-27): a subagent starts with an empty context, so a large source that every
// job and every reader reads again multiplies the cost by jobs × readers × rounds (RNV 025, 03.12.2026).
// A project lists its large sources in its profile (`agent_inputs.large_sources`, regular expressions); an
// Agent call whose description or prompt names one carries `Input package: <folder>` (a folder with a
// manifest.json, a narrow cut of the source) or `Package exemption: <reason of 20+ characters>`, recorded.
// A reader job (the text says reader/okuyucu and not judge/hakem) runs on one of `reader_models`
// (default sonnet, haiku); the judge keeps the strong model. Without the section the gate is off.
import {appendFileSync, existsSync, mkdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

type Bag = Record<string, any>;
export const AGENT_INPUT_FIELDS = ['large_sources', 'reader_models'];
export const READER_MODELS = ['sonnet', 'haiku'];
// Context-inheriting forks and read-only lookups read no source of their own.
const EXEMPT_TYPES = new Set(['fork', 'explore', 'web-fetch', 'claude-code-guide', 'statusline-setup']);
const PACKAGE = /^\s*(?:Input package|Girdi paketi):\s*(.+?)\s*$/im;
const EXEMPTION = /^\s*(?:Package exemption|Paket muafiyeti):\s*(.{20,}?)\s*$/im;
const READER = /\b(?:reader|okuyucu)/i, JUDGE = /\b(?:judge|hakem)/i;

export function validateAgentInputs(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid configuration mapping');
  for (const [key, item] of Object.entries(value as Bag)) {
    if (!AGENT_INPUT_FIELDS.includes(key)) throw new Error('unknown or invalid setting: agent_inputs.' + key);
    if (!Array.isArray(item) || !item.length || item.some(entry => typeof entry !== 'string' || !entry.trim()))
      throw new Error('invalid setting: agent_inputs.' + key);
    if (key === 'large_sources') for (const pattern of item) {
      try { new RegExp(pattern, 'i'); } catch { throw new Error('invalid pattern: agent_inputs.large_sources ' + pattern); }
    }
  }
}

// The refusal for an Agent call (English, the model reads it), or null; an exemption is recorded under
// `<root>/state/agent-inputs.log` (tab-separated: time, description, reason).
export function agentInputRefusal(args: Bag | undefined, policy: Bag | undefined, cwd: string, root: string, now = Date.now()): string | null {
  const rules = policy?.agent_inputs;
  if (!rules || typeof rules !== 'object') return null;
  if (EXEMPT_TYPES.has(String(args?.subagent_type ?? args?.TypeName ?? '').toLowerCase())) return null;
  const description = String(args?.description ?? args?.Role ?? '');
  const text = description + '\n' + String(args?.prompt ?? args?.Prompt ?? '');
  const reasons: string[] = [];
  const large = (rules.large_sources ?? []).find((pattern: string) => new RegExp(pattern, 'i').test(text));
  if (large) {
    const named = PACKAGE.exec(text)?.[1].replace(/^[`"']+|[`"']+$/g, '');
    const exemption = EXEMPTION.exec(text)?.[1];
    if (named) {
      const folder = resolve(cwd, named);
      if (!existsSync(join(folder, 'manifest.json'))) reasons.push('the input package ' + folder + ' has no manifest.json.');
    } else if (exemption) {
      const log = join(root, 'state', 'agent-inputs.log');
      mkdirSync(dirname(log), {recursive: true});
      appendFileSync(log, new Date(now).toISOString() + '\t' + description.replace(/\s+/g, ' ') + '\t' + exemption + '\n');
    } else reasons.push('the job names a large source (' + large + ') but has no `Input package: <folder>` line. Cut a narrow package'
      + ' (a folder with a manifest.json) for the job, or, if the job truly needs the whole source, add `Package exemption: <reason>`.');
  }
  const readers: string[] = rules.reader_models ?? READER_MODELS;
  if (READER.test(text) && !JUDGE.test(text) && !readers.includes(String(args?.model ?? args?.Model ?? '').toLowerCase()))
    reasons.push('a reader job runs on a cheaper model: set `model` to ' + readers.join(' or ') + ' (the judge keeps the strong model).');
  return reasons.length ? reasons.join(' ') : null;
}
