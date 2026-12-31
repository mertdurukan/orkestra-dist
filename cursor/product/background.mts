// Long shell commands run in the background (ADR-0465). Claude Code runs a shell command in the
// foreground unless the model asks otherwise; a week of transcripts (26.11–03.12.2026) held 474
// foreground test runs of 60 s or more (26,7 h), the model idle through each. A command whose measured
// run time in this project reached LONG_MS goes to the background, so the model does the steps that do
// not need its result meanwhile and is notified when it ends.
import {existsSync, mkdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {atomicWrite} from './lean.mts';
import {digest, readText, redact, writeText} from './state.mts';

export const LONG_MS = 60_000;
// ADR-0605: in the week to 31.12.2026, 919 of 924 foreground commands of 60 s or more had a text seen once,
// so no measured time knew them. Claude Code itself moves any main-chat command there at this limit.
export const FOREGROUND_ENV = 'CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS', FOREGROUND_MS = 30_000;
export function limitForeground(claudeDir: string) {
  const file = join(claudeDir, 'settings.json');
  const settings = existsSync(file) ? JSON.parse(readText(file)) : {};
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('invalid Claude settings: ' + file);
  if (settings.env?.[FOREGROUND_ENV] !== undefined) return false;
  atomicWrite(file, JSON.stringify({...settings, env: {...settings.env, [FOREGROUND_ENV]: String(FOREGROUND_MS)}}, null, 2) + '\n');
  return true;
}
const SAMPLES = 5, MAX_KEYS = 500;
// The same command typed from another folder of the project is the same command.
export function commandKey(project: string, command: string) {
  const bare = redact(command).replace(/^\s*(?:cd|Set-Location)\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/i, '');
  return digest([project, bare.replace(/\s+/g, ' ').trim()]);
}
const file = (root: string) => join(root, 'state', 'durations.json');
function read(root: string): Record<string, number[]> {
  try { const value = JSON.parse(readText(file(root))); return value && typeof value === 'object' ? value : {}; }
  catch { return {}; }
}
export function recordDuration(root: string, key: string, ms: number) {
  if (!(ms >= 0)) return;
  const all = read(root);
  const samples = [...(all[key] ?? []), Math.round(ms)].slice(-SAMPLES);
  delete all[key];
  all[key] = samples;
  const keys = Object.keys(all);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_KEYS))) delete all[old];
  mkdirSync(dirname(file(root)), {recursive: true});
  writeText(file(root), JSON.stringify(all));
}
// The median of the last runs (upper middle of an even count: one long run of two is enough to send the
// next one to the background); null when the command never ran to its end here.
export function predicted(root: string, key: string): number | null {
  const samples = [...(read(root)[key] ?? [])].sort((a, b) => a - b);
  return samples.length ? samples[Math.floor(samples.length / 2)] : null;
}
