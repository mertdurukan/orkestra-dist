// Model cache and window profiles (ADR-0367 revision 2): `models.json` holds each model's cache
// prices as multipliers of its own input price, its cache lifetime and its window, with the source
// pages and the check date. Platforms name models differently (`claude-opus-5-5`, Cursor's slug
// `claude-opus-5-5-high` or `composer-2.5`, Antigravity's `gemini-3.8-flash-medium`); names are normalized before matching.
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export type Profile = {id: string; match: string; provider: string; read: number;
  write: number | Record<string, number> | null; ttl: number | null; window: number | null};
export type Table = {schema_version: number; checked_at: string; sources: Record<string, string>; models: Profile[]};

const FILE = fileURLToPath(new URL('./models.json', import.meta.url));
let cached: {table: Table; patterns: [RegExp, Profile][]} | null = null;
export function table(file = FILE): Table {
  if (file !== FILE) return JSON.parse(readFileSync(file, 'utf8'));
  if (!cached) {
    const value: Table = JSON.parse(readFileSync(FILE, 'utf8'));
    cached = {table: value, patterns: value.models.map(row => [new RegExp(row.match), row])};
  }
  return cached.table;
}
// `Claude Opus 5.5` → `claude-opus-5-5`; `claude-opus-5-5[1m]` → `claude-opus-5-5`.
export const normalizeModel = (model: string) =>
  model.toLowerCase().replace(/\[[^\]]*\]/g, '').trim().replace(/[\s_.]+/g, '-');
export function profileFor(model: string | null | undefined): Profile | null {
  if (!model) return null;
  table();
  const name = normalizeModel(model);
  return cached!.patterns.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}
// Cache lifetime: the one the transcript showed, else the model's default (null: not published).
export const cacheLifetime = (profile: Profile | null, observed: number | null | undefined) =>
  observed ?? profile?.ttl ?? null;
// Cache write price in cache-read tokens; null when the model or its write price is unknown.
export function writeUnits(profile: Profile | null, ttl: number | null | undefined) {
  if (!profile || !(profile.read > 0) || profile.write === null || profile.write === undefined) return null;
  if (typeof profile.write === 'number') return profile.write / profile.read;
  const lifetimes = Object.keys(profile.write).map(Number).sort((a, b) => a - b);
  // The longest published lifetime the session's cache reaches; below the shortest, the shortest.
  const key = [...lifetimes].reverse().find(seconds => (ttl ?? lifetimes[0]) >= seconds) ?? lifetimes[0];
  return profile.write[String(key)] / profile.read;
}
// Window: explicit setting, `[1m]` / `[context=300k]` suffix (Claude Code, Cursor model parameter),
// the table, else 200k (the safe side for the ceiling).
export function windowFor(model: string | null | undefined, configured?: number) {
  if (configured && configured > 0) return configured;
  const size = model ? /\[(?:[^\]]*[,\s])?(?:context=)?(\d+(?:\.\d+)?)([km])(?=[,\s\]])/i.exec(model) : null;
  if (size) return Math.round(Number(size[1]) * (size[2].toLowerCase() === 'm' ? 1_000_000 : 1_000));
  return profileFor(model)?.window ?? 200_000;
}
// Days since the table was checked against the provider pages.
export function tableAge(now = Date.now(), file = FILE) {
  return Math.floor((now - Date.parse(table(file).checked_at + 'T00:00:00Z')) / 86_400_000);
}

// Models seen without a price profile, kept per root for `doctor` (newest 50).
export function noteUnpriced(root: string, platform: string, model: string) {
  const directory = join(root, 'state');
  const path = join(directory, 'unpriced-models.json');
  let rows: {platform: string; model: string; at: string}[] = [];
  try { if (existsSync(path)) rows = JSON.parse(readFileSync(path, 'utf8')); } catch { rows = []; }
  if (rows.some(row => row.platform === platform && row.model === model)) return;
  rows = [...rows, {platform, model, at: new Date().toISOString()}].slice(-50);
  mkdirSync(directory, {recursive: true});
  writeFileSync(path, JSON.stringify(rows, null, 2));
}
// A model noted once stays in the file; one the table has priced since is left out (14.12.2026: grok-4.7 got a profile).
export function unpricedModels(root: string): {platform: string; model: string; at: string}[] {
  let rows: {platform: string; model: string; at: string}[];
  try { rows = JSON.parse(readFileSync(join(root, 'state', 'unpriced-models.json'), 'utf8')); } catch { return []; }
  return rows.filter(row => writeUnits(profileFor(row.model), null) === null);
}
