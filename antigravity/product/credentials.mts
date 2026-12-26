// `orkestra credential list|show|set|import|run` (ADR-0439): the person manages a project's credentials in their own
// terminal. `list` prints names, store, place and last change; never a value, so the model may read it.
// `show` and `set` run only on an interactive terminal: an agent's shell is a pipe, so a value never
// enters a model's context through them (the hook also refuses `credential show` and the folder).
// `set` stores in Windows Credential Manager; a plain-text folder reference moves there on its next set.
import {appendFileSync, existsSync, mkdirSync, statSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {execFile, spawn} from 'node:child_process';
import yaml from './vendor/yaml/dist/index.js';
import {atomic, credentialReference, defaultCredentialFolder, loadProfile, parse, resolveCredential} from './policy.mts';
import type {CredentialSources} from './policy.mts';
import {identifier} from './state.mts';

const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
export type Terminal = {interactive: boolean; read: (prompt: string) => Promise<string>};
export type Vault = {
  write: (target: string, value: string) => Promise<void>;
  // Last write time per target; null when the target is not stored.
  written: (targets: string[]) => Promise<Map<string, Date | null>>;
};
export type CredentialOptions = {terminal?: Terminal; vault?: Vault; sources?: CredentialSources; apply?: boolean;
  connection?: string; argv?: string[]};

const STORE = {wincred: 'Windows Kimlik Yöneticisi', folder: 'düz metin dosyası'};
const day = (date: Date | null) => date ? date.toISOString().slice(0, 10) : 'bulunamadı';

export async function credentialCommand(root: string, action: string | undefined, name: string | undefined,
    project: string | undefined, options: CredentialOptions = {}) {
  if (!project) throw new Error('credential needs --project ID');
  identifier(project);
  const profile = loadProfile(root, project);
  const connections: Record<string, string> = profile.device?.connections ?? {};
  const vault = options.vault ?? windowsVault();
  if (action === 'list') {
    if (name) throw new Error('excess arguments');
    const names = Object.keys(connections).sort();
    const references = names.map(item => credentialReference(connections[item]));
    const targets = references.flatMap(ref => ref.kind === 'wincred' ? [ref.target] : []);
    const written = targets.length ? await vault.written(targets) : new Map<string, Date | null>();
    const folder = options.sources?.folderRoot ?? defaultCredentialFolder();
    const rows = names.map((item, index) => {
      const ref = references[index];
      if (ref.kind === 'wincred') return [item, STORE.wincred, ref.target, day(written.get(ref.target) ?? null)];
      const file = join(folder, ref.service, ref.file + '.env');
      return [item, STORE.folder, file + ' ' + ref.key, day(existsSync(file) ? statSync(file).mtime : null)];
    });
    if (!rows.length) return {report: `${project}: kayıtlı kimlik yok. Eklemek için: orkestra credential set AD --project ${project}`, ok: true};
    const widths = [0, 1, 2].map(column => Math.max(...rows.map(row => row[column].length)));
    const lines = rows.map(row => row.map((cell, column) => column < 3 ? cell.padEnd(widths[column]) : cell).join('  '));
    const plain = rows.filter(row => row[1] === STORE.folder).length;
    if (plain) lines.push('', `${plain} kimlik düz metin dosyasında; "orkestra credential set AD --project ${project}" ile Windows Kimlik Yöneticisi'ne taşınır.`);
    return {report: lines.join('\n'), ok: true};
  }
  if (action === 'import') {
    // Every plain-text reference moves into Credential Manager inside this process: value from the file
    // to the vault, never to output, so the agent may run it. Dry run unless --apply; files stay.
    if (name) throw new Error('excess arguments');
    const plain = Object.keys(connections).sort().filter(item => credentialReference(connections[item]).kind === 'folder');
    if (!options.apply)
      return {report: `${project}: ${plain.length} kimlik düz metin dosyasında; --apply ile Windows Kimlik Yöneticisi'ne taşınır.`, ok: true};
    const moved: Record<string, string> = {}, failed: string[] = [];
    for (const item of plain) {
      const target = `Orkestra:${project}:${item}`;
      try {
        await vault.write(target, (await resolveCredential(profile, item, options.sources)).reveal());
        moved[item] = `wincred:${target}`;
      } catch (error) { failed.push(`${item}: ${(error as Error).message}`); }
    }
    if (Object.keys(moved).length) saveReferences(root, project, moved);
    const lines = [`${project}: ${Object.keys(moved).length} kimlik Windows Kimlik Yöneticisi'ne taşındı.`];
    if (failed.length) lines.push(`${failed.length} kimlik dosyada kaldı:`, ...failed.map(line => '  ' + line));
    lines.push(`Düz metin dosyaları silinmedi (${options.sources?.folderRoot ?? defaultCredentialFolder()}); Orkestra artık onları okumuyor.`);
    return {report: lines.join('\n'), ok: failed.length === 0};
  }
  if (action === 'run') {
    // `op run` / `doppler run`: every `CONNECTION.KEY` value goes only into the child's environment as KEY,
    // the child runs without a shell and its output is masked, so the agent may run it (ADR-0439 holds).
    const connection = options.connection, argv = options.argv ?? [];
    if (name || !connection || !NAME.test(connection) || !argv.length)
      throw new Error('credential run needs --connection NAME -- COMMAND [ARGS...]');
    const keys = Object.keys(connections).filter(item => item.startsWith(connection + '.'));
    if (!keys.length) throw new Error('unknown credential connection');
    const entry = {at: new Date().toISOString(), project, connection, command: basename(argv[0]).replace(/\.exe$/i, '')};
    try {
      const env: Record<string, string> = {};
      for (const key of keys) env[key.slice(connection.length + 1)] = (await resolveCredential(profile, key, options.sources)).reveal();
      const exit = await runMasked(argv, env, Object.values(env));
      recordRun(root, {...entry, exit});
      return {exit};
    } catch (error) {
      recordRun(root, {...entry, exit: null, error: (error as Error).message});
      throw error;
    }
  }
  if (action !== 'show' && action !== 'set') throw new Error('credential needs list, show, set, import or run');
  if (!name || !NAME.test(name)) throw new Error('credential needs a NAME (letters, digits, _ . -)');
  const terminal = options.terminal ?? processTerminal();
  // An agent's shell is a pipe; a value is shown or typed only on the person's own terminal.
  if (!terminal.interactive) throw new Error(`credential ${action} runs only in your own terminal, not in an agent's shell`);
  if (action === 'show') {
    if (!Object.hasOwn(connections, name)) throw new Error('unknown credential connection');
    return {report: (await resolveCredential(profile, name, options.sources)).reveal(), ok: true};
  }
  const previous = Object.hasOwn(connections, name) ? credentialReference(connections[name]) : null;
  const target = previous?.kind === 'wincred' ? previous.target : `Orkestra:${project}:${name}`;
  const value = await terminal.read(`${name} değeri (ekranda görünmez): `);
  if (!value) throw new Error('empty credential');
  await vault.write(target, value);
  const reference = `wincred:${target}`;
  if (connections[name] !== reference) saveReferences(root, project, {[name]: reference});
  const lines = [`${name} kaydedildi: ${STORE.wincred} (${target}).`];
  if (previous?.kind === 'folder')
    lines.push(`Eski değer hâlâ düz metin dosyasında: ${join(options.sources?.folderRoot ?? defaultCredentialFolder(), previous.service, previous.file + '.env')} (${previous.key}); artık okunmuyor, silebilirsin.`);
  return {report: lines.join('\n'), ok: true};
}

function recordRun(root: string, entry: object) {
  const path = join(root, 'state', 'credential-runs.jsonl');
  mkdirSync(dirname(path), {recursive: true});
  appendFileSync(path, JSON.stringify(entry) + '\n');
}

function runMasked(argv: string[], secrets: Record<string, string>, values: string[]) {
  return new Promise<number>((done, fail) => {
    const child = spawn(argv[0], argv.slice(1), {env: {...process.env, ...secrets}, stdio: ['inherit', 'pipe', 'pipe']});
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
      const mask = masker(values, text => { to.write(text); });
      from.setEncoding('utf8');
      from.on('data', mask.push);
      from.on('end', mask.end);
    }
    child.on('error', fail);
    child.on('close', (code, signal) => done(code ?? (signal ? 1 : 0)));
  });
}

// Replaces every value with *** and holds back only a tail that could still start one, so a value split
// across chunks is masked too. shortcut: values under 4 characters (`1`, `dev`) stay visible, else all output garbles.
export function masker(values: string[], write: (text: string) => void) {
  const secrets = [...new Set(values)].filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
  let buffer = '';
  return {
    push(chunk: string) {
      buffer += chunk;
      for (const secret of secrets) buffer = buffer.split(secret).join('***');
      let keep = 0;
      for (const secret of secrets)
        for (let size = Math.min(secret.length - 1, buffer.length); size > keep; size--)
          if (buffer.endsWith(secret.slice(0, size))) { keep = size; break; }
      if (buffer.length > keep) write(buffer.slice(0, buffer.length - keep));
      buffer = buffer.slice(buffer.length - keep);
    },
    end() { if (buffer) write(buffer); buffer = ''; },
  };
}

function saveReferences(root: string, project: string, references: Record<string, string>) {
  const path = join(root, 'config', 'device.yaml');
  const device = existsSync(path) ? parse(path) : {schema_version: 1, projects: {}};
  if (device?.schema_version !== 1) throw new Error('unsupported device schema');
  device.projects ??= {};
  const entry = device.projects[project] ??= {};
  entry.connections = {...(entry.connections ?? {}), ...references};
  mkdirSync(dirname(path), {recursive: true});
  atomic(path, yaml.stringify(device));
}

// Hidden entry: raw mode, no echo; a paste arrives as one chunk.
function processTerminal(): Terminal {
  return {
    interactive: !!process.stdin.isTTY && !!process.stdout.isTTY,
    read: prompt => new Promise((done, fail) => {
      const input = process.stdin;
      let value = '';
      const finish = () => { input.setRawMode(false); input.pause(); input.off('data', onData); process.stdout.write('\n'); };
      const onData = (chunk: string) => {
        for (const char of chunk) {
          if (char === '\r' || char === '\n') { finish(); done(value); return; }
          if (char === '\u0003') { finish(); fail(new Error('cancelled')); return; }
          if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
          else value += char;
        }
      };
      process.stdout.write(prompt);
      input.setEncoding('utf8');
      input.setRawMode(true);
      input.on('data', onData);
      input.resume();
    }),
  };
}

// Windows Credential Manager, generic credentials. Targets travel in the environment and the value on
// stdin (base64), never in argv; the blob is UTF-16LE like cmdkey and the Windows UI write it.
const CREDAPI = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class OrkestraVault {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct CREDENTIAL { public uint Flags; public uint Type;
    public string TargetName; public string Comment; public long LastWritten; public uint CredentialBlobSize;
    public IntPtr CredentialBlob; public uint Persist; public uint AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CredWriteW(ref CREDENTIAL c, uint flags);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);
  public static bool Write(string target, byte[] bytes) {
    var c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = "orkestra"; c.Persist = 2;
    c.CredentialBlobSize = (uint)bytes.Length; c.CredentialBlob = Marshal.AllocHGlobal(bytes.Length);
    try { Marshal.Copy(bytes, 0, c.CredentialBlob, bytes.Length); return CredWriteW(ref c, 0); }
    finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static long Written(string target) {
    IntPtr pointer;
    if (!CredReadW(target, 1, 0, out pointer)) return -1;
    try { return ((CREDENTIAL)Marshal.PtrToStructure(pointer, typeof(CREDENTIAL))).LastWritten; } finally { CredFree(pointer); }
  }
}
'@
`;
function powershell(script: string, env: Record<string, string>, input?: string) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Windows Credential Manager unavailable'));
  const system = process.env.SystemRoot ?? 'C:\\Windows';
  return new Promise<string>((done, fail) => {
    const child = execFile(join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(CREDAPI + script, 'utf16le').toString('base64')],
      {env: {SystemRoot: system, ...env}, windowsHide: true, timeout: 30000, maxBuffer: 1 << 20},
      (error, stdout) => error ? fail(new Error('credential helper failed')) : done(stdout));
    child.stdin?.end(input ?? '');
  });
}
// CRED_MAX_CREDENTIAL_BLOB_SIZE is 2560 bytes: UTF-16LE (as cmdkey writes) when it fits, else UTF-8, which
// the reader tells apart by the second byte (a PEM key or a long JSON value does not fit as UTF-16LE).
export function credentialBlob(value: string) {
  const wide = Buffer.from(value, 'utf16le');
  if (wide.length <= 2560) return wide;
  const narrow = Buffer.from(value, 'utf8');
  if (narrow.length <= 2560 && narrow.length > 1 && narrow[1] !== 0) return narrow;
  throw new Error('credential longer than 2560 bytes');
}
export function windowsVault(): Vault {
  return {
    write: async (target, value) => {
      await powershell(`if(-not [OrkestraVault]::Write($env:ORKESTRA_CREDENTIAL_TARGET,[Convert]::FromBase64String([Console]::In.ReadToEnd()))){exit 1}`,
        {ORKESTRA_CREDENTIAL_TARGET: target}, credentialBlob(value).toString('base64'));
    },
    written: async targets => {
      const out = await powershell(`foreach($t in $env:ORKESTRA_CREDENTIAL_TARGETS -split "\`n"){[Console]::Out.WriteLine([OrkestraVault]::Written($t))}`,
        {ORKESTRA_CREDENTIAL_TARGETS: targets.join('\n')});
      const times = out.trim().split(/\r?\n/).map(Number);
      // FILETIME: 100 ns ticks since 1601-01-01.
      return new Map(targets.map((target, index) => [target, times[index] >= 0 ? new Date(times[index] / 10000 - 11644473600000) : null]));
    },
  };
}
