import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MESSAGES, USER_FACING } from './messages.mts';
import { listRules, projectRules } from './config-sync.mts';

// `doctor prompt-audit`: the text Orkestra puts in front of the model, checked without a model call.
// Language (ADR-0386), size, repetition between texts that go in together, and dead message entries.
type Check = {check: string; status: 'ok'|'warn'|'fail'; detail: string};
type Text = {name: string; text: string};
export type AuditOptions = {cwd?: string; rulesFile?: string; sources?: string; messages?: typeof MESSAGES; userFacing?: Set<string>};

const HERE = dirname(fileURLToPath(import.meta.url));
// The first prompt of a session at most: rules, project rules, environment note, the fault-report notes.
export const FIRST_PROMPT_TOKENS = 1500;
// Share of the smaller text's content words found in the other one; measured 27.11.2026: KURALLAR.md 3 and
// diagnosis_rule 0.35, the next pair 0.27.
export const OVERLAP = 0.3;
// One sample argument serves every message: plain ones embed it, JSON ones read their fields from it.
const SAMPLE = JSON.stringify({branch: 'b', patterns: [], title: 't', scope: [], criteria: [], label: 'l', minutes: 1,
  key: 'k', path: 'p', name: 'n', context: 1000, prompt: 'p', model: 'm', allowed: ['m'], effort: 'high', ceiling: 'medium'});
// ~4 characters a token for English text; an estimate, said so in the output.
export const tokens = (text: string) => Math.ceil(text.length / 4);

export function render(fn: (arg: string) => string) {
  try { return fn('x'); } catch { return fn(SAMPLE); }
}
// Turkish letters outside `code` and "quoted" spans (user keywords such as "onay" or `Açık:` stay as typed).
export function turkishWords(text: string) {
  const bare = text.replace(/`[^`]*`/g, ' ').replace(/"[^"]*"/g, ' ').replace(/«[^»]*»/g, ' ');
  return [...new Set(bare.match(/[\p{L}]*[çğıöşüÇĞİÖŞÜ][\p{L}]*/gu) ?? [])];
}
const STOP = new Set(['with', 'that', 'this', 'from', 'before', 'after', 'once', 'only', 'when', 'what', 'your', 'their', 'there',
  'into', 'each', 'every', 'never', 'other', 'than', 'then', 'them', 'they', 'does', 'have', 'which', 'where', 'turn', 'user']);
export function words(text: string) {
  return new Set((text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter(w => !STOP.has(w)));
}
export function overlap(a: string, b: string) {
  const x = words(a), y = words(b);
  const small = Math.min(x.size, y.size);
  if (!small) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / small;
}
// Numbered items of the working rules, each its own text: a repeat names the rule, not the whole file.
function ruleItems(rules: string): Text[] {
  return [...rules.matchAll(/^(\d+)\.\s+(.+)$/gm)].map(m => ({name: `KURALLAR.md ${m[1]}`, text: m[2]}));
}

export function promptAudit(root: string, options: AuditOptions = {}) {
  const checks: Check[] = [];
  const add = (check: string, status: Check['status'], detail: string) => checks.push({check, status, detail});
  const catalog = options.messages ?? MESSAGES, userFacing = options.userFacing ?? USER_FACING;
  const rulesFile = options.rulesFile ?? join(HERE, 'KURALLAR.md');
  let rules = '';
  try { rules = readFileSync(rulesFile, 'utf8').trim(); }
  catch (error) { add('prompt:kurallar', 'fail', `${rulesFile} okunamadı: ${(error as Error).message}`); }

  const model: Text[] = Object.entries(catalog.en ?? {}).filter(([key]) => !userFacing.has(key))
    .map(([key, fn]) => ({name: key, text: render(fn)}));
  const projects: Text[] = listRules(root).map(rule => ({name: `proje kuralı ${rule.slug}`, text: rule.text}));

  // Language: everything the model reads is English (ADR-0386).
  const turkish = [...(rules ? [{name: 'KURALLAR.md', text: rules}] : []), ...model, ...projects]
    .map(t => ({name: t.name, found: turkishWords(t.text)})).filter(t => t.found.length);
  add('prompt:dil', turkish.length ? 'warn' : 'ok', turkish.length
    ? 'modele giden metinde Türkçe: ' + turkish.map(t => `${t.name} (${t.found.slice(0, 3).join(', ')})`).join('; ')
    : `${model.length + projects.length + (rules ? 1 : 0)} metin İngilizce`);

  // Size: the worst first prompt of a session in this folder.
  const cwd = options.cwd ?? process.cwd();
  const here = projectRules(root, cwd) ?? '';
  const pick = (key: string) => model.find(t => t.name === key)?.text ?? '';
  const first: Text[] = [{name: 'KURALLAR.md', text: rules}, {name: 'proje kuralları', text: here},
    {name: 'environments', text: pick('environments')}, {name: 'diagnosis_rule', text: pick('diagnosis_rule')},
    {name: 'silent_error_rule', text: pick('silent_error_rule')}].filter(t => t.text);
  const total = first.reduce((sum, t) => sum + tokens(t.text), 0);
  add('prompt:boyut', total > FIRST_PROMPT_TOKENS ? 'warn' : 'ok', `ilk istem en çok ~${total} token (karakter/4 tahmini, `
    + `sınır ${FIRST_PROMPT_TOKENS}): ` + first.map(t => `${t.name} ${tokens(t.text)}`).join(', ')
    + '; en uzun mesajlar: ' + [...model].sort((a, b) => b.text.length - a.text.length).slice(0, 3)
      .map(t => `${t.name} ${tokens(t.text)}`).join(', '));

  // Repetition: texts that reach the model in the same prompt saying the same thing twice.
  const together: Text[] = [...ruleItems(rules), ...(here ? [{name: 'proje kuralları', text: here}] : []),
    // environments and environments_missing exclude each other; the larger one stands for both.
    ...['environments', 'diagnosis_rule', 'silent_error_rule', 'question_rule']
      .map(key => ({name: key, text: pick(key)})).filter(t => t.text)];
  const repeats: string[] = [];
  for (let i = 0; i < together.length; i++) for (let j = i + 1; j < together.length; j++) {
    const a = together[i], b = together[j];
    if (a.name.startsWith('KURALLAR.md') && b.name.startsWith('KURALLAR.md')) continue;
    const share = overlap(a.text, b.text);
    if (share >= OVERLAP) repeats.push(`${a.name} ~ ${b.name} %${Math.round(share * 100)}`);
  }
  add('prompt:tekrar', repeats.length ? 'warn' : 'ok', repeats.length
    ? `aynı istemde örtüşen metin (sözcük payı ≥ %${Math.round(OVERLAP * 100)}): ${repeats.join('; ')}`
    : `${together.length} metin arasında örtüşme yok`);

  // Dead entries: message() picks the profile language only for USER_FACING keys (ADR-0386 D1).
  const tr = Object.keys(catalog.tr ?? {}), en = Object.keys(catalog.en ?? {});
  const missing = [...tr.filter(k => !en.includes(k)).map(k => `en.${k}`),
    ...[...userFacing].filter(k => !tr.includes(k)).map(k => `tr.${k}`),
    ...[...userFacing].filter(k => !en.includes(k)).map(k => `en.${k}`)];
  if (missing.length) add('prompt:eksik-metin', 'fail', `message() bu anahtarlarda hata verir: ${missing.join(', ')}`);
  const unused = tr.filter(k => !userFacing.has(k));
  const sources = options.sources ?? HERE;
  let code = '';
  try {
    for (const name of readdirSync(sources)) if (name.endsWith('.mts') && !name.endsWith('.test.mts') && name !== 'messages.mts')
      code += readFileSync(join(sources, name), 'utf8') + '\n';
  } catch (error) { add('prompt:olu-metin', 'fail', `${sources} okunamadı: ${(error as Error).message}`); }
  const orphan = code ? en.filter(k => !new RegExp(`['"\`]${k}['"\`]|\\b${k}:`).test(code)) : [];
  const dead = [...(unused.length ? [`tr tablosunda hiç seçilmeyen ${unused.length} anahtar (${unused.join(', ')})`] : []),
    ...(orphan.length ? [`kaynakta anılmayan anahtar: ${orphan.join(', ')}`] : [])];
  add('prompt:olu-metin', dead.length ? 'warn' : 'ok', dead.length ? dead.join('; ') : `${en.length} anahtarın hepsi kullanılıyor`);

  return {ok: !checks.some(c => c.status === 'fail'), checks};
}
