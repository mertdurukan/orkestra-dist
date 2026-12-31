import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { realPath } from './fsutil.mts';
import { fileURLToPath } from 'node:url';
import { configCommand, loadProfile, parse } from './policy.mts';
import { tableAge, unpricedModels } from './models.mts';
import { legacyRoot, rootInfo, rootPath, runtimeRoot } from './state.mts';
import { listRules, RULES_CHARS, slugOf, syncStatus } from './config-sync.mts';
import { cursorModel, quietClaude, SKILL_CHARS, syncClaudeSettings } from './model-guard.mts';
import { DEFAULT_BLOCKED, syncBlockedTools } from './tools.mts';
import { deviceProjects, instructionLeaks, syncProject } from './project-tools.mts';
import { ceilingFor, compactionPoint, DEFAULTS, disableAutoCompact } from './handoff.mts';
import { commandFolder, commandStatus } from './location.mts';
import { desktopMod } from './successor.mts';
import { accountRepositories, brokenMaps, defaultRepository, findPathMap, findWorkspaces, githubAccounts, REPOSITORY, runTool, setup, syncAll, unmappedFolders, unsynced, type Run, runInstall } from './portable.mts';
import { onPath, scanHookTools } from './hook-tools.mts';
import { waitingHandoffs } from './travel.mts';
import { aiGuard } from './ai-izi.mts';

type Check = {check: string; status: 'ok'|'warn'|'fail'; detail: string};
// sources: the old root and its MSIX copies (tests pass their own); packages: where platform packages are installed.
// repair (ADR-0576): 'auto' is every doctor the user runs; `true` (--repair) also moves the old data root, which needs
// the Claude sessions closed first. Unset: report only.
type Options = {project?: string; cwd?: string; home?: string; nodeVersion?: string; repair?: boolean | 'auto'; now?: number;
  claudeDir?: string; core?: string; sources?: {legacy: string | null; copies: string[]}; packages?: string;
  runtime?: string; env?: NodeJS.ProcessEnv; run?: Run; packageRoot?: string};

const PROBE = 'doctor-probe';
// ADR-0531: `present` says the tool is on this device; a hook is missing only where the tool is (14.12.2026: every
// device without Antigravity warned). `install` is the command doctor names.
const DIST = 'https://github.com/mertdurukan/orkestra-dist';
const cursorPlugin = (home: string) => join(home, '.cursor', 'plugins', 'local', 'orkestra');
const antigravityPlugin = (home: string) => join(home, '.gemini', 'config', 'plugins', 'orkestra');
const PLATFORMS: {name: string; label: string; files: (cwd: string, home: string) => string[];
  present?: (home: string, path: string | undefined) => boolean; install?: (home: string) => string}[] = [
  {name: 'claude', label: 'Claude Code', files: (c, h) => [join(c, '.claude', 'settings.json'), join(h, '.claude', 'settings.json')]},
  // Plugin installs (platforms.build) keep hooks in the plugin folder; the older paths are direct hook installs.
  {name: 'cursor', label: 'Cursor', files: (c, h) => [join(c, '.cursor', 'hooks.json'), join(h, '.cursor', 'hooks.json'),
    join(cursorPlugin(h), 'hooks', 'hooks.json')], present: h => existsSync(join(h, '.cursor'))},
  {name: 'antigravity', label: 'Antigravity', files: (c, h) => [join(c, '.agents', 'hooks.json'), join(h, '.gemini', 'antigravity', 'hooks.json'),
    join(antigravityPlugin(h), 'hooks.json')],
    present: (h, path) => ['antigravity', 'antigravity-cli'].some(name => existsSync(join(h, '.gemini', name))) || onPath('agy', path),
    // The signed package; once installed the updater keeps it current (ADR-0431).
    install: h => `git clone --depth 1 ${DIST} "${join(h, '.orkestra', 'orkestra-dist')}", ardından agy plugin install "${join(h, '.orkestra', 'orkestra-dist', 'antigravity')}"`},
];

// ADR-0533: Claude Code keeps orkestra-dist cloned and current as its marketplace; its cursor and antigravity folders
// are the signed packages. Returns the error, or undefined when there was nothing to install from or it ran.
export function installPlatform(name: string, home: string, run: Run) {
  const source = join(home, '.claude', 'plugins', 'marketplaces', MARKETPLACE, name);
  if (!existsSync(source)) return undefined;
  try {
    if (name === 'cursor') { cpSync(source, cursorPlugin(home), {recursive: true}); return undefined; }
    // agy may be a .cmd shim on Windows, which spawn cannot start without cmd.
    const result = process.platform === 'win32' ? run('cmd.exe', ['/d', '/c', 'agy', 'plugin', 'install', source]) : run('agy', ['plugin', 'install', source]);
    return result.ok ? undefined : `agy plugin install: ${result.out || 'başarısız'}`;
  } catch (error) { return (error as Error).message; }
}

function hookInstalled(files: string[]) {
  return files.find(f => {
    try {return existsSync(f) && readFileSync(f, 'utf8').includes('hooks.mts');} catch {return false;}
  });
}

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = 'orkestra';
const MARKETPLACE = 'orkestra';

function readJson(file: string): any {
  try {return JSON.parse(readFileSync(file, 'utf8'));} catch {return undefined;}
}

// Match runtime.mjs's product choice for this plugin, even when doctor runs from a different package.
// ADR-0574: a stale file is brought up to date with the signed updater; the warning stays only when that did not help.
function staticRules(platform: string, root: string, runtime: string, env: NodeJS.ProcessEnv, run?: Run): Check & {updated?: boolean} {
  const check = `kural:${platform}`;
  const file = join(root, 'rules', platform === 'cursor' ? 'orkestra.mdc' : 'AGENTS.md');
  const current = env.ORKESTRA_UPDATE === 'off' ? undefined : readJson(join(runtime, 'current.json'));
  const meta = readJson(join(root, 'orkestra-platform.json'));
  const downloaded = typeof current?.stamp === 'string' && /^[0-9a-f]{12}$/.test(current.stamp)
    && String(current.published ?? '') >= String(meta?.published ?? '')
    ? join(runtime, 'versions', current.stamp) : undefined;
  const core = downloaded && existsSync(join(downloaded, 'hooks.mts')) ? downloaded
    : existsSync(join(root, 'product')) ? join(root, 'product') : HERE;
  const source = join(core, 'KURALLAR.md');
  const text = (path: string) => {
    try { return readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim(); } catch { return undefined; }
  };
  const expected = text(source), installed = text(file);
  const body = platform === 'cursor' ? installed?.replace(/^---\n[\s\S]*?\n---\n/, '').trim() : installed;
  if (expected && body === expected) return {check, status: 'ok', detail: `${file} etkin KURALLAR.md ile aynı`};
  const issue = !expected ? `${source} okunamadı` : installed === undefined ? `${file} yok veya okunamadı` : `${file} etkin KURALLAR.md dosyasından farklı`;
  const updater = join(core, 'updater.mts');
  const updatable = meta?.platform === platform && env.ORKESTRA_UPDATE !== 'off' && existsSync(updater);
  const reload = platform === 'cursor' ? 'Cursor penceresini yeniden yükle' : 'Antigravity oturumunu yeniden aç';
  let failed = '';
  if (updatable && run) {
    const result = run(process.execPath, [updater, 'check', '--root', root]);
    const again = staticRules(platform, root, runtime, env);   // the check may have switched to a newer product
    if (again.status === 'ok') return {check, status: 'ok', detail: `${file} güncellendi; ${reload}`, updated: true};
    failed = ` Kendiliğinden güncellenemedi: ${result.out || 'güncelleyici çalışmadı'}.`;
  }
  const action = updatable ? `Güncelle: node "${updater}" check --root "${root}"` : 'Eklentiyi yeniden kur';
  return {check, status: 'warn', detail: `${issue}.${failed} ${action}; ardından ${reload}`};
}

// Content, not mtime: an installed copy has its own timestamps.
export function coreStamp(dir: string) {
  const hash = createHash('sha256');
  let names: string[];
  try {names = readdirSync(dir).filter(n => n.endsWith('.mts') && !n.endsWith('.test.mts')).sort();} catch {return undefined;}
  if (!names.length) return undefined;
  for (const name of names) hash.update(name + '\0').update(readFileSync(join(dir, name))).update('\0');
  return hash.digest('hex').slice(0, 16);
}

// Self-update (ADR-0406): which downloaded product runs and how the last check went.
export function updateStatus(runtime: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()) {
  if (env.ORKESTRA_UPDATE === 'off') return {stamp: undefined, status: 'ok' as const, detail: 'otomatik güncelleme kapalı (ORKESTRA_UPDATE=off)'};
  const current = readJson(join(runtime, 'current.json'));
  const last = readJson(join(runtime, 'status.json'));
  const stamp: string | undefined = current?.stamp;
  if (stamp && !existsSync(join(runtime, 'versions', stamp, 'hooks.mts')))
    return {stamp: undefined, status: 'warn' as const, detail: `indirilen ${stamp} sürümünün dosyaları yok, paketin kendi kopyası çalışıyor; sonraki denetim yeniden indirir`};
  const running = current?.stamp ? `çalışan sürüm ${current.stamp} (${current.published})` : 'indirilmiş sürüm yok, paketin kendi kopyası çalışıyor';
  if (!last?.checked) return {stamp, status: 'warn' as const, detail: `${running}; henüz denetlenmedi (ilk hook çalışmasında arka planda denetlenir)`};
  const hours = Math.floor((now - Date.parse(last.checked)) / 3600_000);
  if (last.result === 'error') return {stamp, status: 'warn' as const, detail: `${running}; son denetim ${hours} saat önce başarısız: ${last.error}`};
  if (last.result === 'bad') return {stamp, status: 'warn' as const, detail: `${running}; yayındaki ${last.stamp} sürümü bu cihazda yüklenemedi, eski sürüm çalışıyor`};
  if (hours > 24) return {stamp, status: 'warn' as const, detail: `${running}; son denetim ${hours} saat önce, hook'lar çalışmamış olabilir`};
  return {stamp, status: 'ok' as const, detail: `${running}; son denetim ${hours} saat önce, güncel`};
}

const samePath = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase()
  || realPath(a).toLowerCase() === realPath(b).toLowerCase();   // through a symlink (ADR-0507)

// Claude Code: a plugin install (marketplace) or hooks written into settings.json. A package that is
// only built works in `claude --plugin-dir` sessions and is reported so, never as installed.
function claudeHook(packages: string, cwd: string, claudeDir: string, core: string, running = '') {
  const legacy = hookInstalled([join(cwd, '.claude', 'settings.json'), join(claudeDir, 'settings.json')]);
  if (legacy) return {status: 'ok' as const, detail: `Claude Code hook kurulu: ${legacy}`};
  const pkg = join(packages, 'claude-code');
  const install = `claude plugin marketplace add "${pkg}" ve claude plugin install ${PLUGIN}@${MARKETPLACE}`;
  const rebuild = `python -B -m platforms.build claude-code "${pkg}" --replace`;
  const installed = readJson(join(claudeDir, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  const layers = [join(claudeDir, 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
  for (const [key, entries] of Object.entries(installed)) {
    if (key.split('@')[0] !== PLUGIN || !Array.isArray(entries)) continue;
    let enabled: unknown;
    for (const file of layers) {
      const value = readJson(file)?.enabledPlugins?.[key];
      if (value !== undefined) enabled = value;
    }
    const usable = (entries as any[]).filter(e => typeof e?.installPath === 'string'
      && (e.scope === 'user' || (typeof e.projectPath === 'string' && samePath(e.projectPath, cwd))));
    if (!usable.length) return {status: 'warn' as const,
      detail: `${key} yalnız başka bir proje için kurulu; bu klasörde çalışmaz. Kullanıcı kapsamı için: claude plugin install ${key} --scope user`};
    const entry = usable[0];
    const hooks = (() => {try {return readFileSync(join(entry.installPath, 'hooks', 'hooks.json'), 'utf8');} catch {return '';}})();
    const where = `${key} ${entry.version ?? '?'} (${entry.scope})`;
    if (!hooks.includes('/hook/claude-code/') && !hooks.includes('hooks.mts'))
      return {status: 'warn' as const, detail: `${where} kurulu ama hook dosyası yok: ${entry.installPath}. Paketi yeniden kur: ${rebuild}`};
    if (enabled === false)
      return {status: 'warn' as const, detail: `${where} kurulu ama kapalı; aç: claude plugin enable ${key}`};
    const installedStamp = coreStamp(join(entry.installPath, 'product'));
    // ADR-0406: the plugin's own copy may be older than the downloaded product the hooks actually run.
    if (core && installedStamp && installedStamp !== core && running !== core)
      return {status: 'warn' as const, detail: `${where} kurulu ama bu çekirdekten farklı. Güncelle: ${rebuild}, `
        + `claude plugin marketplace update ${MARKETPLACE}, claude plugin update ${key}; sonra oturumu yeniden aç`};
    return {status: 'ok' as const, detail: `Claude Code eklentisi kurulu: ${where}`, plugin: true};
  }
  if (existsSync(join(pkg, 'hooks', 'hooks.json')))
    return {status: 'warn' as const, detail: `Paket hazır ama kalıcı kurulu değil; hook'lar yalnız claude --plugin-dir "${pkg}" `
      + `oturumlarında çalışır. Kalıcı kurulum: ${install}`};
  return {status: 'warn' as const, detail: `Claude Code hook kurulu değil. Kur: ${rebuild.replace(' --replace', '')}, ardından ${install}`};
}

// ADR-0376: the data root left AppData. Its sources are the old root and the MSIX copies Windows made
// of it for packaged apps (Claude desktop: Packages/<app>/LocalCache/Local/Orkestra).
export function rootSources(env: NodeJS.ProcessEnv = process.env) {
  const legacy = legacyRoot(env);
  const packages = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Packages') : '';
  let apps: string[] = [];
  try {apps = packages ? readdirSync(packages) : [];} catch {apps = [];}
  const copies = apps.map(app => join(packages, app, 'LocalCache', 'Local', 'Orkestra')).filter(dir => existsSync(dir));
  return {legacy, copies};
}
// A process of a packaged app sees its own copy under the old root's name, so it cannot tell the two
// apart: a probe written there that shows up in a copy means this process is redirected.
function redirected(legacy: string, copies: string[]) {
  if (!existsSync(legacy) || !copies.length) return false;
  const name = '.redirect-probe-' + randomUUID();
  writeFileSync(join(legacy, name), '');
  try {return copies.some(copy => existsSync(join(copy, name)));}
  finally {rmSync(join(legacy, name), {force: true});}
}
// Every file once; the old root wins (the user's terminal wrote it), a differing copy is kept under
// migration-conflicts/<source>. Platform packages stay where they are installed. Sources are not touched.
function moveRoot(root: string, legacy: string | null, copies: string[]) {
  const conflicts: string[] = [];
  let copied = 0;
  const walk = (from: string, to: string, label: string, relativePath = '') => {
    for (const entry of readdirSync(from, {withFileTypes: true})) {
      if (!relativePath && (entry.name === 'packages' || entry.name.startsWith('.redirect-probe-'))) continue;
      const source = join(from, entry.name), path = join(relativePath, entry.name), target = join(to, entry.name);
      if (entry.isDirectory()) { mkdirSync(target, {recursive: true}); walk(source, target, label, path); continue; }
      if (!entry.isFile()) continue;
      if (!existsSync(target)) { copyFileSync(source, target); copied++; continue; }
      if (readFileSync(target).equals(readFileSync(source))) continue;
      // The old root also wins over a file the new root got before the move (a server that started first).
      const first = label === 'appdata';
      const kept = join(root, 'migration-conflicts', first ? 'new-root' : label, path);
      mkdirSync(dirname(kept), {recursive: true});
      copyFileSync(first ? target : source, kept);
      if (first) copyFileSync(source, target);
      conflicts.push((first ? 'new-root' : label) + '/' + path.replaceAll('\\', '/'));
    }
  };
  mkdirSync(root, {recursive: true});
  const sources = [...(legacy && existsSync(legacy) ? [{dir: legacy, label: 'appdata'}] : []),
    ...copies.map(dir => ({dir, label: basename(resolve(dir, '..', '..', '..'))}))];
  for (const source of sources) walk(source.dir, root, source.label);
  writeFileSync(join(root, MIGRATED), JSON.stringify({at: new Date().toISOString(), sources: sources.map(s => s.dir), copied, conflicts}, null, 2));
  return {copied, conflicts};
}
const MIGRATED = 'migrated-v1.json';

export function doctor(root: string, options: Options = {}) {
  const checks: Check[] = [];
  const repaired: string[] = [];
  let folderCheck = false;
  const add = (check: string, status: Check['status'], detail: string) => checks.push({check, status, detail});

  // First, before `--repair` writes an empty configuration into the new root.
  // Only the user's own root has the old AppData sources; another root (a test, a fixture) has none.
  const own = samePath(root, rootPath());
  const {legacy, copies} = options.sources ?? (own ? rootSources() : {legacy: null, copies: []});
  const pending = !existsSync(join(root, MIGRATED)) && ((legacy && ['config', 'state'].some(d => existsSync(join(legacy, d)))) || copies.length > 0);
  if (!pending) {
    let chosen = '';
    try { const info = rootInfo(); if (own && info.source === 'location') chosen = ` (seçilmiş konum; yönlendirme: ${info.pointer})`; } catch { /* reported by rootPath */ }
    add('veri-koku', 'ok', root + chosen);
  }
  else if (options.repair !== true) add('veri-koku', 'fail', `eski veri taşınmadı (${[legacy, ...copies].filter(Boolean).join(', ')}); `
    + 'Claude oturumlarını kapat, hook sunucusunu durdur ve terminalde çalıştır: node cli.mts doctor --repair');
  else if (legacy && redirected(legacy, copies)) add('veri-koku', 'fail',
    'bu süreç bir uygulama paketinin içinde (AppData yönlendiriliyor); --repair komutunu kendi terminalinde çalıştır');
  else {
    const moved = moveRoot(root, legacy, copies);
    repaired.push(root);
    add('veri-koku', moved.conflicts.length ? 'warn' : 'ok', `${moved.copied} dosya taşındı: ${root}`
      + (moved.conflicts.length ? `; farklı kopyalar migration-conflicts altında: ${moved.conflicts.join(', ')}` : ''));
  }
  // Nothing else is repaired before the move: an empty new configuration would win over the old one.
  const repair = options.repair && checks.at(-1)!.status !== 'fail';

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const major = Number.parseInt(nodeVersion.split('.')[0], 10);
  if (Number.isFinite(major) && major >= 24) add('node', 'ok', `Node ${nodeVersion}`);
  else add('node', 'fail', `Node ${nodeVersion} eski; en az 24 gerekir`);

  const configFile = join(root, 'config', 'orchestrator.yaml');
  let orchestratorOk = true;
  if (!existsSync(configFile)) {
    if (repair) {
      configCommand(root, 'init');
      repaired.push(configFile);
      add('orchestrator.yaml', 'ok', 'yoktu; boş yapılandırma oluşturuldu');
    } else add('orchestrator.yaml', 'warn', 'yapılandırma dosyası yok');
  } else {
    // loadProfile hem orchestrator hem device okur; yalnızca orchestrator'ı ayırmak için geçici kök kullanılır.
    const tmp = mkdtempSync(join(tmpdir(), 'doctor-'));
    try {
      mkdirSync(join(tmp, 'config'));
      copyFileSync(configFile, join(tmp, 'config', 'orchestrator.yaml'));
      loadProfile(tmp, PROBE);
      add('orchestrator.yaml', 'ok', 'geçerli');
    } catch (error) {
      orchestratorOk = false;
      add('orchestrator.yaml', 'fail', `geçersiz: ${(error as Error).message}`);
    } finally {rmSync(tmp, {recursive: true, force: true});}
  }

  const deviceFile = join(root, 'config', 'device.yaml');
  if (!existsSync(deviceFile)) { add('device.yaml', 'ok', 'yok (isteğe bağlı)'); folderCheck = orchestratorOk && existsSync(configFile); }
  else {
    try {
      loadProfile(root, options.project ?? PROBE);
      add('device.yaml', 'ok', 'geçerli');
      // A profile with no workspace here is never found by its folder: sessions there get the default
      // profile without a word (27.11.2026: an entry lost from device.yaml went unnoticed).
      if (orchestratorOk && existsSync(configFile)) folderCheck = true;
    } catch (error) {
      if (!orchestratorOk) add('device.yaml', 'warn', 'orchestrator.yaml geçersiz olduğundan denetlenemedi');
      else add('device.yaml', 'fail', `geçersiz: ${(error as Error).message}`);
    }
  }

  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? homedir();
  // A test passing `home` must not read the real CLAUDE_CONFIG_DIR.
  const claudeDir = options.claudeDir
    ?? (options.home !== undefined ? join(home, '.claude') : process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'));
  const env = options.env ?? process.env;
  // ADR-0531: the scan writes the folder of a profile whose repository is cloned in a folder opened here; a profile
  // with no folder on this device is normal (not every project is on every device), named but no warning.
  if (folderCheck) {
    const found = findWorkspaces(root, claudeDir, true);
    for (const [name, folder] of Object.entries(found.added)) repaired.push(`proje klasörü: ${name} → ${folder}`);
    const workspaces = (existsSync(deviceFile) ? (parse(deviceFile) as any)?.projects : undefined) ?? {};
    const unmapped = Object.keys((parse(configFile) as any)?.projects ?? {})
      .filter(name => typeof workspaces[name]?.workspace !== 'string' && !found.ambiguous[name]).sort();
    const ambiguous = Object.entries(found.ambiguous).map(([name, folders]) => `${name} (${folders.join(', ')})`);
    if (ambiguous.length) add('proje klasörleri', 'warn', `birden çok klonu olan profil: ${ambiguous.join('; ')}; doğrusunu seç: orkestra setup --workspace "PROJE=KLASOR"`);
    else if (unmapped.length) add('proje klasörleri', 'ok', `bu cihazda klasörü olmayan profil: ${unmapped.join(', ')}; `
      + 'deposu olan profilin klasörü, o klasör burada açılınca kendiliğinden eklenir; öbürü için: orkestra setup --workspace "PROJE=KLASOR"');
  }
  // A test passing `home` must not ask the device's GitHub sign-in either.
  const run: Run = options.run ?? (options.home !== undefined ? () => ({ok: false, out: ''}) : runTool);

  // Sync repository and project rules (ADR-0397); moving between machines (ADR-0503, ADR-0504).
  if (repair) {
    // Connects only to a repository that already exists (a new machine); making one is `orkestra setup`.
    let url: string | null = null;
    if (!syncStatus(root).connected) try { url = defaultRepository(run, false); } catch { /* no GitHub sign-in */ }
    let paths: Record<string, string> = {};
    try {
      if (url) { paths = setup(root, claudeDir, url, [], options.now, {run, home}).paths; repaired.push('eşitleme deposu: ' + url); }
      else if (unsynced(root, claudeDir)) { syncAll(root, claudeDir, options.now); repaired.push('eşitleme'); }
    } catch (error) { add('eşitleme', 'warn', 'onarılamadı: ' + (error as Error).message); }
    for (const line of brokenMaps(root, true)) repaired.push('yol eşlemesi silindi (klasör yok): ' + line);
    for (const [name, folder] of Object.entries(findWorkspaces(root, claudeDir, true).added)) repaired.push(`proje klasörü: ${name} → ${folder}`);
    for (const [from, to] of Object.entries({...paths, ...findPathMap(root, home)})) repaired.push(`yol eşlemesi: ${from} → ${to}`);
  }
  const synced = syncStatus(root);
  if (!synced.connected) add('eşitleme deposu', 'ok', 'bağlı değil (isteğe bağlı); bağlamak için: orkestra setup');
  else add('eşitleme deposu', synced.ahead || synced.pending ? 'warn' : 'ok', `${synced.url}; son eşitleme `
    + (synced.last ? new Date(synced.last).toISOString().slice(0, 16).replace('T', ' ') : 'hiç')
    + (synced.pending ? `; ${synced.pending} değişiklik gönderilmedi` : '') + (synced.ahead ? `; ${synced.ahead} commit gönderilmedi` : ''));
  if (synced.connected) {
    // ADR-0503: the background sync's last failure, until a sync succeeds; ADR-0504: what this machine has not sent.
    const syncError = join(root, 'state', 'sync-error.txt'), waiting = unsynced(root, claudeDir);
    if (existsSync(syncError)) add('eşitleme', 'warn', 'son eşitleme başarısız: ' + readFileSync(syncError, 'utf8').trim() + '; orkestra sync');
    else add('eşitleme', waiting ? 'warn' : 'ok', waiting ? `${waiting} defter / Claude ayarı depoya gitmedi; orkestra sync ya da doctor --repair`
      : 'bu cihazın defterleri ve Claude ayarları depoda');
    const signedIn = /github\.com/i.test(synced.url ?? '') ? run('gh', ['auth', 'status']).ok : null;
    if (signedIn !== null) add('github girişi', signedIn ? 'ok' : 'warn', signedIn ? 'gh girişi var' : 'gh girişi yok; eşitleme push edemez: gh auth login --web');
    // ADR-0506 K4: the repository's owner is the account git pushes with, and no other signed-in account has its own.
    const owner = signedIn ? slugOf(synced.url ?? '')?.split('/')[0] : undefined, accounts = owner ? githubAccounts(run) : null;
    if (owner && accounts?.active) {
      const others = accountRepositories(run, accounts).filter(login => login.toLowerCase() !== owner);
      // ADR-0527: sync uses the owner's own token, so another active account matters only when the owner is not signed in.
      const ownerSignedIn = accounts.logins.some(login => login.toLowerCase() === owner);
      const problems = [...(!ownerSignedIn ? [`depo ${owner} hesabında ama gh'de bu hesap girişli değil; eşitleme ulaşamaz: gh auth login --web (${owner} ile), ardından etkin hesabı geri al: gh auth switch -u ${accounts.active}`] : []),
        ...others.map(login => `${login}/${REPOSITORY} de var; cihazlar iki ayrı depoyla eşitleniyor olabilir, öbür cihazlarda: orkestra setup --from ${synced.url}`)];
      add('github hesabı', problems.length ? 'warn' : 'ok', problems.length ? problems.join('; ') : (accounts.active.toLowerCase() === owner ? `${accounts.active}; eşitleme deposu bu hesapta` : `etkin hesap ${accounts.active}; eşitleme ${owner} hesabının girişiyle yapılır`));
    }
  }
  // ADR-0517: the programs the synced hooks call; the scan installs a missing one with a known package itself.
  const installer: Run = options.run ?? (options.home !== undefined ? () => ({ok: false, out: ''}) : runInstall);
  const hookTools = scanHookTools(root, claudeDir, installer, env.PATH ?? env.Path);
  for (const program of hookTools.installed) repaired.push('hook programı kuruldu: ' + program);
  for (const program of hookTools.upgraded) repaired.push('hook programı güncellendi: ' + program);
  add('hook programları', hookTools.status, hookTools.installed.length && hookTools.status === 'ok' ? 'kuruldu: ' + hookTools.installed.join(', ') + '; ' + hookTools.detail : hookTools.detail);
  // ADR-0505: handoffs written on another machine, waiting here; `/devam` in a new chat of the folder takes one.
  const waitingHere = waitingHandoffs(root, {now: options.now, home, foreign: true});
  if (waitingHere.length) add('devirler', 'ok', `bu cihazda devralınmayı bekleyen ${waitingHere.length} devir: `
    + waitingHere.slice(0, 5).map(record => `${record.folder ?? 'klasörü bulunamadı'} — ${record.name} (${record.at.slice(0, 16).replace('T', ' ')})`).join('; ')
    + '; o klasörde yeni sohbet açıp /devam yazın');
  const broken = brokenMaps(root);
  if (broken.length) add('yol eşlemesi', 'warn', 'klasörü bu cihazda olmayan eşleme: ' + broken.join(', ') + '; silmek için: orkestra doctor --repair');
  const unmapped = unmappedFolders(root);
  // ADR-0574: like a profile with no folder here (ADR-0531), a project that is not on this device is no fault.
  if (unmapped.length) add('yol eşlemesi', 'ok', 'bu cihazda karşılığı olmayan defter klasörü: ' + unmapped.join(', ')
    + '; klasör bu cihazda varsa: orkestra setup --map "FROM=BU_CIHAZDAKI_KLASOR"');
  const rules = listRules(root), over = rules.filter(rule => rule.size > RULES_CHARS);
  if (rules.length) add('proje kuralları', over.length ? 'warn' : 'ok', `${rules.length} proje`
    + (over.length ? `; ${RULES_CHARS} karakteri aşan, kırpılarak giren: ${over.map(rule => rule.slug).join(', ')}` : ''));

  if (options.project !== undefined) {
    try {
      const profile = loadProfile(root, options.project);
      if (profile.source === 'project') add('proje profili', 'ok', `${options.project} için proje profili var`);
      else add('proje profili', 'warn', 'proje profili yok, varsayılan control profili');
    } catch (error) {
      add('proje profili', 'fail', `okunamadı: ${(error as Error).message}`);
    }
  }

  // A test passing `home` must not read the device's runtime either.
  const runtime = options.runtime ?? (options.home !== undefined ? join(home, '.orkestra', 'runtime') : runtimeRoot(env));
  const update = updateStatus(runtime, env, options.now);
  add('guncelleme', update.status, update.detail);
  for (const p of PLATFORMS) {
    if (p.name === 'claude') {
      const c = claudeHook(options.packages ?? join((own && legacyRoot()) || root, 'packages'), cwd, claudeDir, options.core ?? coreStamp(HERE) ?? '',
        update.stamp ? coreStamp(join(runtime, 'versions', update.stamp)) : '');
      add('hook:claude', c.status, c.detail);
      // The desktop app's handoff needs the orkestra-devir mod; an install older than ADR-0457 lacks it.
      if ('plugin' in c) {
        const mod = desktopMod(cwd, claudeDir);
        add('devir:claude-masaustu', mod.state === 'ready' ? 'ok' : 'warn', mod.state === 'ready' ? `${mod.key} kurulu`
          : `${mod.key} ${mod.state === 'missing' ? 'kurulu değil' : 'kapalı'}; Claude masaüstü uygulamasında devirde sohbet kendiliğinden sürmez, `
            + `devir metni elle yapıştırılır. Düzelt: ${mod.install}, sonra Claude uygulamasını yeniden başlat`);
      }
      continue;
    }
    let found = hookInstalled(p.files(cwd, home));
    if (!found && p.present?.(home, env.PATH ?? env.Path)) {
      // ADR-0533: the tool is here but its hook is not; install it from the Claude Code marketplace copy of orkestra-dist.
      const error = installPlatform(p.name, home, installer);
      found = hookInstalled(p.files(cwd, home));
      if (found) { repaired.push(`${p.label} eklentisi kuruldu: ${found}`); add(`hook:${p.name}`, 'ok', `${p.label} hook kuruldu: ${found}` + (p.name === 'cursor' ? '; Cursor penceresini yeniden yükle' : '')); continue; }
      if (error) { add(`hook:${p.name}`, 'warn', `${p.label} hook kurulamadı: ${error}` + (p.install ? '; elle: ' + p.install(home) : '')); continue; }
    }
    if (found) add(`hook:${p.name}`, 'ok', `${p.label} hook kurulu: ${found}`);
    else if (p.present && !p.present(home, env.PATH ?? env.Path)) add(`hook:${p.name}`, 'ok', `${p.label} bu cihazda yok; hook gerekmez`);
    else add(`hook:${p.name}`, 'warn', `${p.label} hook kurulu değil` + (p.install ? '; kur: ' + p.install(home) : ''));
  }

  for (const [platform, plugin] of [['cursor', cursorPlugin(home)], ['antigravity', antigravityPlugin(home)]]) {
    if (!existsSync(plugin)) continue;
    const {updated, ...rules} = staticRules(platform, plugin, runtime, env, installer);
    if (updated) repaired.push(`${platform} eklentisi güncellendi: ${plugin}`);
    checks.push(rules);
  }

  // The `orkestra` terminal command (ADR-0412).
  const command = commandStatus({folder: commandFolder(home), path: env.PATH ?? env.Path});
  add('orkestra komutu', command.status, command.detail);

  // Model defaults (ADR-0403): Claude Code's user settings follow the `defaults` profile (repair writes
  // them); Cursor's one CLI model is compared only; Antigravity has no lasting model setting.
  if (orchestratorOk) {
    let models: Record<string, any> = {};
    try { models = loadProfile(root, 'default').policy?.models ?? {}; } catch { /* reported above */ }
    if (models['claude-code']) {
      try {
        const synced = syncClaudeSettings(root, claudeDir, !!repair);
        if (!synced.changes.length) add('model:claude', 'ok', 'Claude Code varsayılan modeli profille aynı');
        else if (repair) { repaired.push(synced.file); add('model:claude', 'ok', 'düzeltildi (sonraki oturumdan geçerli): ' + synced.changes.join('; ')); }
        else add('model:claude', 'warn', 'profilden farklı: ' + synced.changes.join('; ') + '; düzeltmek için: node cli.mts doctor --repair');
      } catch (error) { add('model:claude', 'warn', 'Claude Code ayarı okunamadı: ' + (error as Error).message); }
    }
    const wanted = models.cursor?.model, current = cursorModel(home);
    if (wanted && current && current !== wanted) add('model:cursor', 'warn', `Cursor CLI modeli ${current}, profil ${wanted}; terminalde cursor-agent açıp /model ${wanted} seç (Cursor uygulamasındaki seçim bu ayarı değiştirmez)`);
    else if (wanted && current) add('model:cursor', 'ok', `Cursor modeli profille aynı (${wanted})`);
    if (models.antigravity?.model) add('model:antigravity', 'ok', `Antigravity kalıcı model ayarı tutmuyor; oturumu agy --model ${models.antigravity.model} ile aç ya da uygulamada seç`);
  }

  // ADR-0539: Claude Code features that spend tokens unasked; repair turns them off. ADR-0540: `on` in the
  // defaults profile (`settings-set defaults.claude.FIELD on`) keeps one open and is no warning.
  try {
    let want: Record<string, string> = {};
    try { want = loadProfile(root, 'default').policy?.claude ?? {}; } catch { /* reported above */ }
    const quiet = quietClaude(claudeDir, !!repair, want);
    const forced = want.prompt_suggestion !== 'on' && ['true', '1'].includes(String(env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toLowerCase())
      ? ['prompt suggestion ortam değişkeniyle açık (CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION); kabuk profilinden kaldır'] : [];
    if (repair && quiet.changes.length && !repaired.includes(quiet.file)) repaired.push(quiet.file);
    const open = repair ? forced : [...quiet.changes, ...forced];
    const state = (field: string, name: string) => name + (want[field] === 'on' ? ' açık (ayarla)' : ' kapalı');
    add('claude:yan-cagrilar', open.length ? 'warn' : 'ok', open.length
      ? open.join('; ') + (repair ? '' : '; düzeltmek için: orkestra doctor --repair (sonraki oturumdan geçerli)')
      : state('prompt_suggestion', 'prompt suggestion') + ', ' + state('computer_use', 'computer use')
        + ', skill açıklamaları ' + (want.skill_descriptions === 'on' ? 'tam (ayarla)' : SKILL_CHARS + ' karakter')
        + (repair && quiet.changes.length ? ' (düzeltildi; sonraki oturumdan geçerli)' : ''));
  } catch (error) { add('claude:yan-cagrilar', 'warn', 'Claude Code ayarı okunamadı: ' + (error as Error).message); }

  // ADR-0613: the token rules every session start applies, checked on this device: the blocked tool groups
  // (ADR-0481) and each project's MCP list and tool rules (ADR-0524, ADR-0612); repair applies them.
  try {
    const blocked = syncBlockedTools(root, claudeDir, !!repair);
    if (repair && blocked.changed && !repaired.includes(blocked.file)) repaired.push(blocked.file);
    add('token:engelli-araclar', blocked.changed && !repair ? 'warn' : 'ok', blocked.changed
      ? (repair ? 'düzeltildi (sonraki oturumdan geçerli)' : 'Claude ayarı engel listesinden farklı; düzeltmek için: orkestra doctor --repair')
      : `${Object.keys(DEFAULT_BLOCKED).length - blocked.choices.enabled.length} grup kapalı` + (blocked.choices.enabled.length ? `; açık bırakılan: ${blocked.choices.enabled.join(', ')}` : ''));
  } catch (error) { add('token:engelli-araclar', 'warn', 'Claude Code ayarı okunamadı: ' + (error as Error).message); }
  // ADR-0614: the handoff ceiling (ADR-0609) holds only while Claude Code's own compaction is off; a `true` the user wrote stays.
  try {
    const file = join(claudeDir, 'settings.json'), compact = readJson(file)?.autoCompactEnabled;
    if (compact === undefined && repair && disableAutoCompact(claudeDir, root) && !repaired.includes(file)) repaired.push(file);
    const point = compactionPoint(root, 'claude-code'), ceiling = point ? ceilingFor(point) : DEFAULTS.ceiling;
    add('token:devir-tavani', compact === undefined && !repair ? 'warn' : 'ok', compact === undefined && !repair
      ? 'Claude Code sıkıştırması kapatılmamış; düzeltmek için: orkestra doctor --repair'
      : `tavan ${ceiling / 1000}k` + (compact === true ? `; sıkıştırma senin ayarınla açık, tavan ölçülen ${point ? point / 1000 + 'k noktanın altında' : 'noktayla sınırlanır'}` : '; Claude Code sıkıştırması kapalı'));
  } catch (error) { add('token:devir-tavani', 'warn', 'denetlenemedi: ' + (error as Error).message); }
  // A test passing `home` must not read this computer's transcripts or ~/.claude.json.
  if (options.home === undefined) for (const [project, workspace] of deviceProjects(root)) {
    if (!existsSync(workspace)) continue;
    try {
      const result = syncProject(root, project, workspace, {apply: !!repair});
      if (!result.managed) continue;
      const drift = [...result.folders!.filter(item => item.changed).map(item => item.folder), ...(result.servers_changed ? ['~/.claude.json disabledMcpServers'] : [])];
      if (repair) repaired.push(...drift.map(item => `${project} araç listesi: ${item}`));
      add('token:proje-araclari:' + project, drift.length && !repair ? 'warn' : 'ok', drift.length
        ? (repair ? 'düzeltildi (yeni sohbetten geçerli): ' : 'izin listesi uygulanmamış: ') + drift.join(', ') + (repair ? '' : '; düzeltmek için: orkestra doctor --repair')
        : `${result.allowed!.length} sunucuya izin, ${result.folders!.length} klasörde uygulanmış`);
      // ADR-0616: only the account switch stops a claude.ai connector's instructions in the desktop app.
      const leaks = instructionLeaks(root, project, workspace);
      if (leaks.length) add('token:connector-talimati:' + project, 'warn', `${leaks.join(', ')} proje listesinde yok ama talimatı projenin en yeni sohbetine geldi; `
        + 'Claude uygulaması connector\'ı proje bazında kapatamıyor. Hiçbir projede kullanılmıyorsa hesapta kapat: Ayarlar → Connectors (hesapta yeni kapattıysan uyarı sonraki sohbette kalkar)');
    } catch (error) { add('token:proje-araclari:' + project, 'warn', 'denetlenemedi: ' + (error as Error).message); }
  }

  // ADR-0544: the git hook against AI names (dal adı, atıf) and the attribution switches; repair writes them.
  // A test passing `home` keeps git's global configuration in that folder.
  {
    const gitEnv = options.home !== undefined ? {...process.env, GIT_CONFIG_GLOBAL: join(home, '.gitconfig')} : undefined;
    const guard = aiGuard({home, claudeDir, packageRoot: options.packageRoot ?? env.ORKESTRA_PACKAGE_ROOT, apply: !!repair, env: gitEnv});
    if (repair) repaired.push(...guard.written.filter(file => !repaired.includes(file)));
    const branch = spawnSync('git', ['branch', '--show-current'], {cwd, encoding: 'utf8', windowsHide: true}).stdout?.trim() ?? '';
    const prefix = branch.startsWith('claude/') ? [`bu çalışma kopyasının dalı ${branch}: Claude uygulamasında Ayarlar → Code → Branch prefix'i feature yap (hesap ayarı, dosyası yok)`] : [];
    const open = [...(repair ? [] : guard.changes), ...guard.problems, ...prefix];
    add('ai-izi', open.length ? 'warn' : 'ok', open.length
      ? open.join('; ') + (!repair && guard.changes.length ? '; düzeltmek için: orkestra doctor --repair' : '')
      : 'dal adı ve commit/PR atfı denetimi kurulu' + (repair && guard.changes.length ? ' (düzeltildi)' : ''));
  }

  // Handoff prices (ADR-0367): the profile table is re-checked against the provider pages every 90
  // days; a model seen without a profile hands off only at the quality ceiling.
  const age = tableAge(options.now);
  add('model-fiyatlari', age > 90 ? 'warn' : 'ok', age > 90
    ? `models.json ${age} gündür denetlenmedi; sağlayıcı fiyat sayfalarından yenile`
    : `models.json ${age} günlük`);
  const unpriced = unpricedModels(root);
  if (unpriced.length) add('fiyatsiz-modeller', 'warn', 'devirde yalnız kalite tavanı uygulanıyor: '
    + unpriced.map(row => row.platform + ':' + row.model).join(', ') + '; models.json profili ekle');

  return {ok: !checks.some(c => c.status === 'fail'), checks, repaired};
}
