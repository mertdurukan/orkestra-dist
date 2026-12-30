#!/usr/bin/env node
// Self-update (ADR-0406). A push to main publishes signed platform packages to the public repository
// mertdurukan/orkestra-dist; `update/latest.json` lists every shipped file's SHA-256 and is signed with
// ed25519. A device downloads a newer product into <runtime>/versions/<stamp>, checks every hash, loads it
// once in a child process, then switches <runtime>/current.json. Hooks pick it up on their next run
// (platforms/entry.mjs); nothing reaches the model.
import {createHash, createPublicKey, createPrivateKey, sign as signBytes, verify as verifyBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {runtimeRoot} from './state.mts';
import {isMain} from './fsutil.mts';

export const SOURCE = 'https://raw.githubusercontent.com/mertdurukan/orkestra-dist';
// More than one key lets a new signing key ship before the old one is retired. The first is the one every
// installed version knows (GitHub Actions); the second signs on the user's Mac (ADR-0602).
export const PUBLIC_KEYS = [
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAHlIaAcr+kzjkUzRQpq5coHmn7TS88ZBtxGiQlm8BogM=\n-----END PUBLIC KEY-----\n',
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAq+ty+2buMm6BD/ASJwGogSFJbvm0/f1wVNOUMJRDTdI=\n-----END PUBLIC KEY-----\n',
];
export const PLATFORMS = ['claude-code', 'cursor', 'antigravity'];
// Cursor and Antigravity run the plugin folder they were given, so its own files (hooks.json, rules) are
// kept current here; Claude Code keeps its plugin cache itself (marketplace auto-update).
export const SYNCED = ['cursor', 'antigravity'];
const KEEP_VERSIONS = 3;
const LOCK_STALE_MS = 10 * 60_000;
const STAMP = /^[0-9a-f]{12}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const HASH = /^[0-9a-f]{64}$/;
const PUBLISHED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SAFE_PATH = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export type Files = Record<string, string>;
export type Manifest = {format: 1; stamp: string; published: string; commit: string; source: string;
  product: Files; packages: Record<string, Files>; signature?: string};

const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
function writeJsonAtomic(path: string, data: unknown) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n');
  renameSync(temp, path);
}
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

// Sorted keys, no spaces: the bytes that are signed.
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return '{' + Object.keys(value).sort().filter(key => (value as any)[key] !== undefined)
      .map(key => JSON.stringify(key) + ':' + canonical((value as any)[key])).join(',') + '}';
  return JSON.stringify(value);
}
const signed = (manifest: Manifest) => Buffer.from(canonical({...manifest, signature: undefined}));

export function signManifest(manifest: Manifest, privateKeyPem: string): Manifest {
  return {...manifest, signature: signBytes(null, signed(manifest), createPrivateKey(privateKeyPem)).toString('base64')};
}

export function verifyManifest(manifest: Manifest, keys = PUBLIC_KEYS) {
  if (typeof manifest?.signature !== 'string') return false;
  const signature = Buffer.from(manifest.signature, 'base64');
  return keys.some(key => { try { return verifyBytes(null, signed(manifest), createPublicKey(key), signature); } catch { return false; } });
}

const validFiles = (files: unknown): files is Files => !!files && typeof files === 'object' && !Array.isArray(files)
  && Object.entries(files).every(([path, hash]) => SAFE_PATH.test(path) && typeof hash === 'string' && HASH.test(hash));

export function validManifest(manifest: any): manifest is Manifest {
  return manifest?.format === 1 && STAMP.test(manifest.stamp) && PUBLISHED.test(manifest.published)
    && COMMIT.test(manifest.commit) && PLATFORMS.includes(manifest.source)
    && validFiles(manifest.product) && 'hooks.mts' in manifest.product && 'updater.mts' in manifest.product
    && !!manifest.packages && Object.keys(manifest.packages).every(name => PLATFORMS.includes(name))
    && Object.values(manifest.packages).every(validFiles);
}

// The hashes of every file under `dir` (forward-slash paths), leaving out the top-level names in `skip`.
export function fileHashes(dir: string, skip: string[] = []): Files {
  const files: Files = {};
  const walk = (folder: string, prefix: string) => {
    for (const entry of readdirSync(folder, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!prefix && skip.includes(entry.name)) continue;
      if (entry.isDirectory()) walk(join(folder, entry.name), path);
      else if (entry.isFile()) files[path] = sha256(readFileSync(join(folder, entry.name)));
    }
  };
  walk(dir, '');
  return files;
}

type Fetch = (url: string, init?: {signal?: AbortSignal}) => Promise<{ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>}>;
async function download(fetcher: Fetch, url: string, hash?: string) {
  const response = await fetcher(url, {signal: AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error(`download failed (${response.status}): ${url}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (hash && sha256(data) !== hash) throw new Error(`hash mismatch: ${url}`);
  return data;
}
async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => { while (next < items.length) await work(items[next++]); }));
}

function lock(runtime: string): (() => void) | null {
  const path = join(runtime, 'update.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try { closeSync(openSync(path, 'wx')); return () => { try { unlinkSync(path); } catch { /* gone */ } }; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      try { if (Date.now() - statSync(path).mtimeMs < LOCK_STALE_MS) return null; unlinkSync(path); } catch { /* raced */ }
    }
  }
  return null;
}

// Loads the new product's hook modules in a child process; a release that does not load is never switched to.
export function selfTest(dir: string) {
  const result = spawnSync(process.execPath, [join(dir, 'updater.mts'), 'selftest'], {encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: {...process.env, ORKESTRA_HOOK_SERVER: 'off'}});
  return result.status === 0 ? null : (result.stderr || result.error?.message || `exit ${result.status}`).trim().slice(0, 500);
}

// Writes the package files that differ from the release into a Cursor or Antigravity plugin folder.
async function syncPackage(fetcher: Fetch, source: string, manifest: Manifest, root: string) {
  const platform = readJson(join(root, 'orkestra-platform.json'))?.platform;
  const files = manifest.packages[platform];
  if (!SYNCED.includes(platform) || !files) return 0;
  const changed = Object.entries(files).filter(([path, hash]) => {
    try { return sha256(readFileSync(join(root, path))) !== hash; } catch { return true; }
  });
  const fetched = new Map<string, Buffer>();
  await eachLimited(changed, 8, async ([path, hash]) => {
    fetched.set(path, await download(fetcher, `${source}/${manifest.commit}/${platform}/${path}`, hash));
  });
  for (const [path] of changed) {
    const target = join(root, path);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target + '.update', fetched.get(path)!);
    renameSync(target + '.update', target);
  }
  return changed.length;
}

export type CheckOptions = {root?: string; scheduled?: string; env?: NodeJS.ProcessEnv; fetch?: Fetch; source?: string; keys?: string[];
  now?: () => Date; test?: (dir: string) => string | null};
export type Status = {checked: string; result: 'current' | 'updated' | 'bad' | 'busy' | 'error'; stamp?: string;
  published?: string; synced?: number; error?: string};

export async function check(options: CheckOptions = {}): Promise<Status> {
  const env = options.env ?? process.env;
  const runtime = runtimeRoot(env);
  const fetcher = options.fetch ?? (fetch as unknown as Fetch);
  const source = options.source ?? env.ORKESTRA_UPDATE_SOURCE ?? SOURCE;
  const now = options.now ?? (() => new Date());
  mkdirSync(join(runtime, 'versions'), {recursive: true});
  const release = lock(runtime);
  const finish = (status: Omit<Status, 'checked'>): Status => {
    const full = {checked: now().toISOString(), ...status};
    if (status.result !== 'busy') try { writeJsonAtomic(join(runtime, 'status.json'), full); } catch { /* next check */ }
    return full;
  };
  if (!release) {
    // Another platform may take the lock between scheduleCheck and this detached process.
    if (options.scheduled && options.root) {
      const platform = readJson(join(options.root, 'orkestra-platform.json'))?.platform;
      const mark = join(runtime, `last-check-${PLATFORMS.includes(platform) ? platform : 'unknown'}`);
      try { if (readFileSync(mark, 'utf8') === options.scheduled) unlinkSync(mark); } catch { /* gone */ }
    }
    return finish({result: 'busy'});
  }
  try {
    const manifest = JSON.parse((await download(fetcher, `${source}/main/update/latest.json`)).toString('utf8'));
    if (!validManifest(manifest)) throw new Error('release manifest is malformed');
    if (!verifyManifest(manifest, options.keys)) throw new Error('release signature does not verify');
    const {stamp, published} = manifest;
    const bad = readJson(join(runtime, 'bad.json'));
    if (Array.isArray(bad) && bad.includes(stamp)) return finish({result: 'bad', stamp, published});
    const current = readJson(join(runtime, 'current.json'));
    const bundled = options.root ? String(readJson(join(options.root, 'orkestra-platform.json'))?.published ?? '') : '';
    // A package built later than the release keeps its files; its product is newer than what would be written.
    const sync = async () => options.root && bundled <= published ? syncPackage(fetcher, source, manifest, options.root) : 0;
    // ADR-0603: a version whose folder is gone is not current; it is downloaded again.
    const present = !!current && existsSync(join(runtime, 'versions', String(current.stamp), 'hooks.mts'));
    if (present && (current.stamp === stamp || String(current.published ?? '') >= published) || bundled > published)
      return finish({result: 'current', stamp: current?.stamp ?? stamp, published: current?.published ?? published, synced: await sync()});
    const dir = join(runtime, 'versions', stamp);
    if (!existsSync(join(dir, 'hooks.mts'))) {
      const part = `${dir}.part-${process.pid}`;
      rmSync(part, {recursive: true, force: true});
      const entries = Object.entries(manifest.product);
      await eachLimited(entries, 8, async ([path, hash]) => {
        const data = await download(fetcher, `${source}/${manifest.commit}/${manifest.source}/product/${path}`, hash);
        mkdirSync(dirname(join(part, path)), {recursive: true});
        writeFileSync(join(part, path), data);
      });
      rmSync(dir, {recursive: true, force: true});
      renameSync(part, dir);
    }
    const failed = (options.test ?? selfTest)(dir);
    if (failed) {
      writeJsonAtomic(join(runtime, 'bad.json'), [...(Array.isArray(bad) ? bad : []), stamp]);
      throw new Error(`release ${stamp} does not load: ${failed}`);
    }
    const previous = present && STAMP.test(String(current.stamp)) ? {stamp: current.stamp, published: current.published, commit: current.commit} : null;
    writeJsonAtomic(join(runtime, 'current.json'), {stamp, published, commit: manifest.commit, activated: now().toISOString(), previous});
    prune(runtime, [stamp, previous?.stamp].filter(Boolean) as string[]);
    return finish({result: 'updated', stamp, published, synced: await sync()});
  } catch (error) {
    return finish({result: 'error', error: error instanceof Error ? error.message : String(error)});
  } finally { release(); }
}

// Keeps the active and previous versions and the newest others up to KEEP_VERSIONS; a folder still in use
// (Windows) stays until a later check.
function prune(runtime: string, keep: string[]) {
  const folder = join(runtime, 'versions');
  const others = readdirSync(folder).filter(name => !keep.includes(name))
    .map(name => ({name, time: statSync(join(folder, name)).mtimeMs})).sort((a, b) => b.time - a.time);
  for (const {name} of others.slice(Math.max(0, KEEP_VERSIONS - keep.length)))
    try { rmSync(join(folder, name), {recursive: true, force: true}); } catch { /* in use */ }
}

if (isMain(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'selftest') {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const name of ['hooks.mts', 'hook-server.mts', 'doctor.mts']) await import(pathToFileURL(join(here, name)).href);
  } else if (command === 'check') {
    const at = rest.indexOf('--root'), scheduled = rest.indexOf('--scheduled');
    const status = await check({root: at >= 0 ? resolve(rest[at + 1]) : undefined, scheduled: scheduled >= 0 ? rest[scheduled + 1] : undefined});
    console.log(JSON.stringify(status));
    if (status.result === 'error') process.exitCode = 1;
  } else {
    console.error('usage: updater.mts check [--root PACKAGE] | selftest');
    process.exitCode = 2;
  }
}
