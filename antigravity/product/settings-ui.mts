// `settings-ui`: a one-page settings editor served on 127.0.0.1 for as long as the page is open.
// Every file is shown as text; a save is checked with the product's own rules before it is written,
// then `doctor` runs. The page holds a one-time token; a request without it, from another origin or
// with another Host header (DNS rebinding) is refused. No ping for IDLE_MS → the service stops.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { rootInfo } from './state.mts';
import { atomic, parseText, setSetting, setWorkspace, validateConfig, validateDevice } from './policy.mts';
import { doctor } from './doctor.mts';
import { moveRoot } from './location.mts';
import { turkish } from './config-messages.mts';
import { listRules, RULES_CHARS, saveRules, syncStatus } from './config-sync.mts';
import { claudeDirOf, setup, syncAll } from './portable.mts';

export const FILES: Record<string, {title: string; help: string; empty: string; check: (value: unknown, root: string) => unknown}> = {
  'orchestrator.yaml': {title: 'Kurallar', help: 'Projelerin modu, GitHub/Jira/PostgreSQL izinleri, push dalları, limitler.',
    empty: 'schema_version: 1\nprojects: {}\n', check: value => validateConfig(value)},
  'device.yaml': {title: 'Bu bilgisayar', help: 'Proje klasörleri ve kimlik bilgisi referansları (şifrenin kendisi değil).',
    empty: 'schema_version: 1\nprojects: {}\n', check: (value, root) => validateDevice(value, root)},
};
const IDLE_MS = 90_000;

export type Options = {env?: NodeJS.ProcessEnv; open?: boolean; idleMs?: number; port?: number; cwd?: string};
export type Running = {url: string; port: number; closed: Promise<void>; close: () => void};

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"});
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function body(req: IncomingMessage): Promise<any> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 2 * 1024 * 1024) { fail(new Error('too large')); req.destroy(); } else chunks.push(chunk); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { fail(new Error('json required')); } });
    req.on('error', fail);
  });
}

export function openBrowser(url: string, platform = process.platform) {
  const [command, args] = platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(command, args as string[], {detached: true, stdio: 'ignore', windowsHide: true});
  child.on('error', () => {});
  child.unref();
}

export function snapshot(env: NodeJS.ProcessEnv, cwd: string) {
  const info = rootInfo(env);
  // First: its repairs may write the files shown below (ADR-0576).
  let checks: unknown;
  // A test passing `env` must not reach this device's own home folder: doctor updates the plugins there (ADR-0574).
  const own = env === process.env ? {} : {env, home: dirname(info.home)};
  try {
    const result = doctor(info.root, {cwd, repair: 'auto', ...own});
    checks = [...result.repaired.map(detail => ({check: 'onarıldı', status: 'ok', detail})), ...result.checks];
  } catch (error) { checks = [{check: 'doctor', status: 'fail', detail: String((error as Error).message)}]; }
  const files = Object.entries(FILES).map(([name, meta]) => {
    const path = join(info.root, 'config', name);
    const exists = existsSync(path);
    return {name, title: meta.title, help: meta.help, path, exists, text: exists ? readFileSync(path, 'utf8') : meta.empty};
  });
  // Output language: the global `defaults.language` (a project's own `language` overrides it).
  let language = 'tr';
  try { language = (validateConfig(parseText(files[0].text)) as any).defaults?.language ?? 'tr'; } catch {}
  // Projects of orchestrator.yaml with this machine's folder (device.yaml), for the folder form; an
  // unreadable file leaves the list empty (the file's own card shows its error on save, doctor names it).
  let projects: {name: string; workspace: string}[] = [];
  try {
    const device = (parseText(files[1].text) as any)?.projects ?? {};
    projects = Object.keys((validateConfig(parseText(files[0].text)) as any).projects).sort()
      .map(name => ({name, workspace: typeof device[name]?.workspace === 'string' ? device[name].workspace : ''}));
  } catch {}
  return {root: info.root, source: info.source, home: info.home, files, checks, language, projects,
    sync: syncStatus(info.root), rules: listRules(info.root), rulesLimit: RULES_CHARS};
}
// `base` is the text the page loaded: a file changed since then (another tab, an editor, an agent's
// settings command) is not overwritten, or the whole-text save would drop the entries added meanwhile.
export function save(env: NodeJS.ProcessEnv, name: string, text: string, base: unknown) {
  const meta = FILES[name];
  if (!meta) throw new Error('bilinmeyen dosya');
  if (typeof text !== 'string') throw new Error('metin gerekli');
  if (typeof base !== 'string') throw new Error('sayfanın yüklediği metin gerekli; sayfayı yenile');
  const root = rootInfo(env).root;
  const path = join(root, 'config', name);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : meta.empty;
  if (current !== base) throw new Error(`${name} bu sayfa açıldıktan sonra değişti; sayfayı yenile ve değişikliğini yeniden yap`);
  meta.check(parseText(text), root);
  mkdirSync(join(root, 'config'), {recursive: true});
  atomic(path, text.endsWith('\n') ? text : text + '\n');
  return {path};
}

export async function serveSettings(options: Options = {}): Promise<Running> {
  const env = options.env ?? process.env, cwd = options.cwd ?? process.cwd();
  const token = randomBytes(24).toString('base64url');
  const idleMs = options.idleMs ?? IDLE_MS;
  let port = 0, timer: NodeJS.Timeout | undefined, finish!: () => void;
  const closed = new Promise<void>(ok => { finish = ok; });
  const authorized = (value: unknown) => {
    const given = Buffer.from(String(value ?? '')), wanted = Buffer.from(token);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  };
  const server = createServer(async (req, res) => {
    touch();
    const origin = `http://127.0.0.1:${port}`;
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 421, {error: 'host'});
    if (req.headers.origin !== undefined && req.headers.origin !== origin) return send(res, 403, {error: 'origin'});
    const url = new URL(req.url ?? '/', origin);
    if (req.method === 'GET' && url.pathname === '/') {
      if (!authorized(url.searchParams.get('t'))) return send(res, 403, 'Bu sayfa yalnız açılış bağlantısıyla açılır.', 'text/plain; charset=utf-8');
      return send(res, 200, page(token), 'text/html; charset=utf-8');
    }
    if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) return send(res, 404, {error: 'not found'});
    // sendBeacon cannot set headers: the close call carries the token in the query.
    if (!authorized(req.headers['x-token'] ?? url.searchParams.get('t'))) return send(res, 403, {error: 'token'});
    try {
      if (url.pathname === '/api/close') { send(res, 200, {closed: true}); return stop(); }
      // The tab went away: stop soon, unless the page comes back (a reload touches the timer again).
      if (url.pathname === '/api/bye') { send(res, 200, {ok: true}); if (timer) clearTimeout(timer); timer = setTimeout(stop, 5000); return; }
      if (url.pathname === '/api/ping') return send(res, 200, {ok: true});
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, {error: 'json required'});
      const input = await body(req);
      if (url.pathname === '/api/state') return send(res, 200, snapshot(env, cwd));
      if (url.pathname === '/api/save') {
        const saved = save(env, input.name, input.text, input.base);
        return send(res, 200, {...saved, ...snapshot(env, cwd)});
      }
      if (url.pathname === '/api/workspace') {
        const saved = setWorkspace(rootInfo(env).root, String(input.project ?? ''), String(input.folder ?? ''));
        return send(res, 200, {...saved, ...snapshot(env, cwd)});
      }
      if (url.pathname === '/api/language') {
        const saved = setSetting(rootInfo(env).root, 'defaults.language', String(input.language ?? ''));
        return send(res, 200, {...saved, ...snapshot(env, cwd)});
      }
      if (url.pathname === '/api/location') {
        const move = await moveRoot(String(input.path ?? '').trim(), !!input.apply, env);
        return send(res, 200, {move, ...snapshot(env, cwd)});
      }
      // Sync repository and project rules (ADR-0397).
      if (url.pathname === '/api/rules') {
        const saved = saveRules(rootInfo(env).root, String(input.slug ?? ''), input.text);
        return send(res, 200, {...saved, ...snapshot(env, cwd)});
      }
      if (url.pathname === '/api/sync') {
        const root = rootInfo(env).root;
        // The whole sync, as `orkestra sync`: ledgers and Claude settings too, one at a time (ADR-0604).
        const result = input.url !== undefined ? setup(root, claudeDirOf(env), String(input.url)) : syncAll(root, claudeDirOf(env));
        return send(res, 200, {result, ...snapshot(env, cwd)});
      }
      return send(res, 404, {error: 'not found'});
    } catch (error) {
      return send(res, 400, {error: turkish(error instanceof Error ? error.message : String(error))});
    }
  });
  function touch() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(stop, idleMs);
    timer.unref?.();
  }
  function stop() {
    if (timer) clearTimeout(timer);
    server.close(() => finish());
    server.closeAllConnections?.();
  }
  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(options.port ?? 0, '127.0.0.1', () => ok()); });
  port = (server.address() as {port: number}).port;
  touch();
  const url = `http://127.0.0.1:${port}/?t=${token}`;
  if (options.open !== false) openBrowser(url);
  return {url, port, closed, close: stop};
}

function page(token: string) {
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Orkestra Ayarları</title>
<style>
:root{--bg:#f7f7f5;--card:#fff;--fg:#1d1d1b;--muted:#6b6b66;--line:#deded8;--accent:#2f5fd0;--ok:#1f7a3f;--warn:#9a6700;--fail:#b42318;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#20201e;--fg:#ececea;--muted:#a3a39d;--line:#363633;--accent:#7ea2ff;--ok:#5cc47e;--warn:#e0b44c;--fail:#ff7b6b;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:980px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:0}
.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-top:16px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.grow{flex:1;min-width:200px}
code{font:13px ui-monospace,Consolas,monospace;word-break:break-all}
textarea{width:100%;min-height:220px;margin-top:10px;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:13px/1.5 ui-monospace,Consolas,monospace;resize:vertical}
input,select{padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
button{padding:8px 14px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}button:disabled{opacity:.5;cursor:default}
.msg{margin-top:8px;font-size:14px}.ok{color:var(--ok)}.warn{color:var(--warn)}.fail{color:var(--fail)}
ul{margin:8px 0 0;padding-left:18px}li{margin:2px 0}
</style></head><body><main>
<div class="row"><div class="grow"><h1>Orkestra Ayarları</h1><div class="muted">Metni düzenle, Kaydet'e bas. Kaydetmeden önce kurallara göre kontrol edilir; hatalı dosya yazılmaz.</div></div>
<button id="close">Kapat</button></div>
<section class="card"><h2>Çıktı dili</h2>
<div class="muted">Ajanın sana yazdığı yanıtların dili. Yerleşik teknik terimler (tenant, agent, commit) İngilizce kalabilir. Bir projenin kendi <code>language</code> alanı bunu geçersiz kılar.</div>
<div class="row" style="margin-top:10px"><select id="language" aria-label="Çıktı dili"><option value="tr">Türkçe</option><option value="en">English</option></select></div>
<div class="msg" id="languageMsg"></div></section>
<section class="card"><h2>Ayar klasörü</h2>
<div class="muted" id="where"></div>
<div class="row" style="margin-top:10px"><input class="grow" id="target" placeholder="Yeni klasör, ör. D:\\Ayarlar\\orkestra" aria-label="Yeni ayar klasörü">
<button id="check">Kontrol et</button><button id="move" class="primary" disabled>Taşı</button></div>
<div class="msg" id="moveMsg"></div></section>
<section class="card"><h2>Eşitleme deposu</h2>
<div class="muted">Kendi GitHub hesabında açtığın özel bir depo. Ayarlar ve proje kuralları oraya gider; device.yaml bu bilgisayarda kalır. Giriş için bu bilgisayardaki git oturumu kullanılır.</div>
<div class="muted" id="syncState" style="margin-top:6px"></div>
<div class="row" style="margin-top:10px"><input class="grow" id="repo" placeholder="https://github.com/kullanici/orkestra-ayarlar.git" aria-label="Eşitleme deposu adresi">
<button id="connect">Bağla</button><button id="syncNow" class="primary" disabled>Şimdi eşitle</button></div>
<div class="msg" id="syncMsg"></div></section>
<div id="files"></div>
<section class="card"><h2>Proje kuralları</h2>
<div class="muted">Projenin origin adresine göre eşleşir (owner/repo). Oturumun ilk isteminde çalışma kurallarının ardından bağlama girer; çelişirse proje kuralı geçerli olur. İngilizce yaz.</div>
<div id="rules"></div>
<div class="row" style="margin-top:10px"><input class="grow" id="slug" placeholder="owner/repo" aria-label="Yeni proje (owner/repo)"><button id="addRule">Ekle</button></div></section>
<section class="card"><h2>Durum (doctor)</h2><ul id="checks"></ul></section>
</main><script>
const token=${JSON.stringify(token)};
const api=(path,data)=>fetch(path,{method:'POST',headers:{'content-type':'application/json','x-token':token},body:JSON.stringify(data||{})})
  .then(async r=>{const j=await r.json();if(!r.ok)throw new Error(j.error||r.status);return j;});
const el=(tag,props,...kids)=>{const n=Object.assign(document.createElement(tag),props||{});n.append(...kids);return n;};
function render(s){
  document.getElementById('where').textContent='Şu an: '+s.root+(s.source==='location'?' (seçilmiş konum; yönlendirme: '+s.home+')':' (varsayılan)');
  const box=document.getElementById('files');box.replaceChildren();
  for(const f of s.files){
    const area=el('textarea',{value:f.text,spellcheck:false});area.setAttribute('aria-label',f.name);
    const msg=el('div',{className:'msg'});const btn=el('button',{className:'primary',textContent:'Kaydet'});
    btn.onclick=async()=>{btn.disabled=true;msg.className='msg';msg.textContent='Kaydediliyor…';
      try{const r=await api('/api/save',{name:f.name,text:area.value,base:f.text});f.text=r.files.find(x=>x.name===f.name).text;msg.className='msg ok';msg.textContent='Kaydedildi: '+r.path;checks(r.checks);}
      catch(e){msg.className='msg fail';msg.textContent='Kaydedilmedi: '+e.message;}finally{btn.disabled=false;}};
    const card=el('section',{className:'card'},el('div',{className:'row'},el('div',{className:'grow'},el('h2',{textContent:f.title+' — '+f.name}),
      el('div',{className:'muted',textContent:f.help}),el('code',{textContent:f.path+(f.exists?'':' (henüz yok; kaydedince oluşur)')})),btn));
    if(f.name==='device.yaml')card.append(workspaceForm(s.projects||[]));
    card.append(area,msg);box.append(card);
  }
  checks(s.checks);
  syncView(s.sync);rulesView(s.rules,s.rulesLimit);
  document.getElementById('language').value=s.language;
}
// Project folder on this machine: picked and typed, never hand-written YAML (an indent error kept it from saving).
function workspaceForm(projects){
  const pick=el('select'),folder=el('input',{className:'grow',placeholder:'Klasör, ör. /Users/ad/proje ya da C:\\\\Mert\\\\proje'}),
    btn=el('button',{textContent:'Klasörü kaydet'}),msg=el('div',{className:'msg'});
  pick.setAttribute('aria-label','Proje');folder.setAttribute('aria-label','Proje klasörü');
  pick.append(...projects.map(p=>el('option',{value:p.name,textContent:p.name+(p.workspace?'':' (klasör yok)')})));
  const fill=()=>{const p=projects.find(x=>x.name===pick.value);folder.value=p?p.workspace:'';};pick.onchange=fill;fill();
  if(!projects.length){pick.disabled=folder.disabled=btn.disabled=true;msg.className='msg muted';msg.textContent='Önce Kurallar dosyasına (orchestrator.yaml) bir proje ekle.';}
  btn.onclick=async()=>{btn.disabled=true;msg.className='msg';msg.textContent='Kaydediliyor…';
    try{const r=await api('/api/workspace',{project:pick.value,folder:folder.value});render(r);
      const form=document.getElementById('workspaceForm'),select=form.querySelector('select');select.value=r.project;select.onchange();
      const out=form.querySelector('.msg');out.className='msg ok';out.textContent='Kaydedildi: '+r.project+' → '+r.workspace;}
    catch(e){msg.className='msg fail';msg.textContent='Kaydedilmedi: '+e.message;btn.disabled=false;}};
  return el('div',{id:'workspaceForm'},el('h3',{textContent:'Proje klasörü ekle ya da değiştir',style:'font-size:15px;margin:12px 0 0'}),
    el('div',{className:'row',style:'margin-top:8px'},pick,folder,btn),msg);
}
document.getElementById('language').onchange=async e=>{const msg=document.getElementById('languageMsg');e.target.disabled=true;
  try{const r=await api('/api/language',{language:e.target.value});render(r);msg.className='msg ok';msg.textContent='Kaydedildi: yeni oturumlarda geçerli.';}
  catch(x){msg.className='msg fail';msg.textContent='Kaydedilmedi: '+x.message;}finally{e.target.disabled=false;}};
function syncView(st){const box=document.getElementById('syncState');document.getElementById('syncNow').disabled=!st.connected;
  if(!st.connected){box.textContent='Bağlı değil: ayarlar yalnız bu bilgisayarda.';return;}
  document.getElementById('repo').value=st.url||'';
  box.textContent='Bağlı: '+st.url+' · son eşitleme: '+(st.last?new Date(st.last).toLocaleString('tr-TR'):'hiç')+' · bekleyen değişiklik: '+st.pending+(st.ahead?' · gönderilmemiş commit: '+st.ahead:'');}
function ruleCard(slug,text,limit){const area=el('textarea',{value:text,spellcheck:false});area.setAttribute('aria-label',slug);
  const msg=el('div',{className:'msg'}),btn=el('button',{className:'primary',textContent:'Kaydet'}),count=el('span',{className:'muted'});
  const tally=()=>{const n=area.value.trim().length;count.textContent=n+' / '+limit;count.className=n>limit?'fail':'muted';};area.oninput=tally;tally();
  btn.onclick=async()=>{btn.disabled=true;try{const r=await api('/api/rules',{slug,text:area.value});msg.className='msg ok';msg.textContent='Kaydedildi: '+r.path;syncView(r.sync);checks(r.checks);}
    catch(e){msg.className='msg fail';msg.textContent='Kaydedilmedi: '+e.message;}finally{btn.disabled=false;}};
  return el('div',{className:'card'},el('div',{className:'row'},el('h2',{className:'grow',textContent:slug}),count,btn),area,msg);}
function rulesView(list,limit){document.getElementById('rules').replaceChildren(...list.map(r=>ruleCard(r.slug,r.text,limit)));
  document.getElementById('addRule').onclick=()=>{const slug=document.getElementById('slug').value.trim().toLowerCase();
    if(!/^[a-z0-9][a-z0-9._-]*[/][a-z0-9][a-z0-9._-]*$/.test(slug))return alert('owner/repo biçiminde yaz');
    document.getElementById('rules').append(ruleCard(slug,'',limit));document.getElementById('slug').value='';};}
const syncMsg=document.getElementById('syncMsg');
async function runSync(data,btn){btn.disabled=true;syncMsg.className='msg';syncMsg.textContent='Eşitleniyor…';
  try{const r=await api('/api/sync',data),x=r.result;syncMsg.className='msg ok';
    syncMsg.textContent='Tamam: '+x.pulled+' commit alındı, '+x.pushed+' commit gönderildi.'+(x.backup&&x.backup.length?' Üzerine yazılan yerel dosyalar yedeklendi: '+x.backup.join(', '):'');render(r);}
  catch(e){syncMsg.className='msg fail';syncMsg.textContent='Eşitlenmedi: '+e.message;}finally{btn.disabled=false;}}
document.getElementById('connect').onclick=e=>runSync({url:document.getElementById('repo').value},e.target);
document.getElementById('syncNow').onclick=e=>runSync({},e.target);
function checks(list){const ul=document.getElementById('checks');ul.replaceChildren(...(list||[]).map(c=>el('li',{className:c.status==='ok'?'ok':c.status==='warn'?'warn':'fail',textContent:c.check+': '+c.detail})));}
const target=document.getElementById('target'),move=document.getElementById('move'),moveMsg=document.getElementById('moveMsg');
target.oninput=()=>{move.disabled=true;moveMsg.textContent='';};
document.getElementById('check').onclick=async()=>{moveMsg.className='msg';try{const r=await api('/api/location',{path:target.value});
  moveMsg.className='msg ok';moveMsg.textContent=r.move.note;move.disabled=r.move.from.toLowerCase()===r.move.to.toLowerCase();}
  catch(e){moveMsg.className='msg fail';moveMsg.textContent=e.message;move.disabled=true;}};
move.onclick=async()=>{if(!confirm('Ayarlar ve görev kayıtları yeni klasöre taşınsın mı? Eski klasör silinmez.'))return;
  move.disabled=true;try{const r=await api('/api/location',{path:target.value,apply:true});moveMsg.className='msg ok';
  moveMsg.textContent='Taşındı ('+r.move.copied+' dosya). '+r.move.note;render(r);}catch(e){moveMsg.className='msg fail';moveMsg.textContent=e.message;}};
document.getElementById('close').onclick=()=>{fetch('/api/close?t='+encodeURIComponent(token),{method:'POST'}).finally(()=>{document.body.innerHTML='<main><h1>Kapatıldı</h1><p class="muted">Servis durdu. Bu sekmeyi kapatabilirsin.</p></main>';});};
addEventListener('pagehide',()=>navigator.sendBeacon('/api/bye?t='+encodeURIComponent(token)));
setInterval(()=>api('/api/ping').catch(()=>{}),20000);
api('/api/state').then(render).catch(e=>{document.getElementById('where').textContent='Okunamadı: '+e.message;});
</script></body></html>`;
}
