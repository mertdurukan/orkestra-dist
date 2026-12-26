import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Replaced decisions live in `docs/adr/arsiv` (ADR-0578): the folder itself holds only what is in force.
export const ARCHIVE = 'arsiv';
// Every ADR file, relative to docs/adr, in number order.
export function adrFiles(root: string): string[] {
  const dir = join(root, 'docs', 'adr'), archive = join(dir, ARCHIVE);
  return [...(existsSync(dir) ? readdirSync(dir) : []), ...(existsSync(archive) ? readdirSync(archive).map(n => ARCHIVE + '/' + n) : [])]
    .filter(n => /^ADR-\d+.*\.md$/.test(basename(n))).sort((a, b) => basename(a) < basename(b) ? -1 : 1);
}
const adrId = (file: string) => basename(file).match(/^ADR-\d+/)![0];

// Closed open items (ADR-0404): an ADR that closes an item a document lists as open names that document
// on a `**Kapatır:**` line; the document must then cite the ADR. P09-YUK.md kept "Açık iş: SessionStart'ı
// da sunucuya almak" after ADR-0373 had done it, and a recommendation was built on it (28.11.2026).
export type Finding = {adr: string; doc: string; problem: 'missing'|'uncited'};

export function closedItems(root: string): Finding[] {
  const dir = join(root, 'docs', 'adr');
  const findings: Finding[] = [];
  for (const name of adrFiles(root)) {
    const id = adrId(name);
    const line = readFileSync(join(dir, name), 'utf8').match(/^\*\*Kapatır:\*\*(.*)$/m);
    if (!line) continue;
    for (const doc of [...line[1].matchAll(/`([^`]+)`/g)].map(m => m[1])) {
      const path = join(root, doc);
      if (!existsSync(path)) findings.push({adr: id, doc, problem: 'missing'});
      else if (!new RegExp(`\\b${id}\\b`).test(readFileSync(path, 'utf8'))) findings.push({adr: id, doc, problem: 'uncited'});
    }
  }
  return findings;
}

// Gaps a change opens (ADR-0443): from ADR-0443 on, every ADR has a `**Açtığı boşluklar:**` line naming what
// the change newly breaks, leaves uncovered or assumes, each closed or put to the user, or saying none and why.
// 87aac61 and de4c258 fixed gaps that the previous change had opened and only the user had noticed.
export const GAPS_FROM = 443;

export function missingGaps(root: string): string[] {
  const dir = join(root, 'docs', 'adr');
  return adrFiles(root).filter(n => Number(adrId(n).slice(4)) >= GAPS_FROM)
    .filter(n => !/^\*\*Açtığı boşluklar:\*\*(?:[ \t]+\S.*|[ \t]*\n+[ \t]*- \S.*)$/m.test(readFileSync(join(dir, n), 'utf8')))
    .map(adrId);
}

// Superseded and amended decisions (ADR-0514): a newer ADR names each earlier ADR it changes on its
// `**Önceki kararlar:**` line as `ADR-NNNN yerine geçer` (the old decision no longer holds) or `ADR-NNNN
// değiştirir` (part of it changed), or says `Yok` and why. The old ADR's `**Durum:**` then reads `Yerini
// ADR-NNNN aldı`, or its `**Değiştiren:**` line names the newer one; both directions are checked. ADR-0511
// still read "Kabul edildi" after ADR-0512 replaced its 260k ceiling (the `**Kapatır:**` check passed on a
// citation in its body), and ADR-0410, ADR-0411, ADR-0466 after ADR-0485 removed what they decided.
export const RELATIONS_FROM = 514;
export const STATUSES = ['Önerildi', 'Kabul edildi', 'Reddedildi', 'Yerini ADR-'];
export type Relation = {adr: string; old: string; kind: 'yerine geçer'|'değiştirir'};
export type RelationFinding = {adr: string; problem: string};

type Record = {id: string; file: string; title: string; status: string; previous?: string; amendedBy: string[]; closes: string[]};

function records(root: string): Record[] {
  const dir = join(root, 'docs', 'adr');
  return adrFiles(root).map(file => {
    const text = readFileSync(join(dir, file), 'utf8');
    const field = (name: string) => text.match(new RegExp(`^\\*\\*${name}:\\*\\*[ \\t]*(.*)$`, 'm'))?.[1].trim();
    return {
      id: adrId(file), file,
      title: (text.match(/^# ADR-\d+:\s*(.*)$/m)?.[1] ?? file).trim(),
      status: field('Durum') ?? '',
      previous: field('Önceki kararlar'),
      amendedBy: field('Değiştiren')?.match(/ADR-\d{4}/g) ?? [],
      closes: [...(field('Kapatır') ?? '').matchAll(/`([^`]+)`/g)].map(m => m[1]),
    };
  });
}

export function relations(root: string): Relation[] {
  return records(root).flatMap(r => [...(r.previous ?? '').matchAll(/(ADR-\d{4}) (yerine geçer|değiştirir)/g)]
    .map(m => ({adr: r.id, old: m[1], kind: m[2] as Relation['kind']})));
}

export function relationFindings(root: string): RelationFinding[] {
  const all = records(root);
  const byId = new Map(all.map(r => [r.id, r]));
  const rels = relations(root);
  const out: RelationFinding[] = [];
  for (const r of all) {
    if (!STATUSES.some(s => r.status.startsWith(s))) out.push({adr: r.id, problem: `Durum şunlardan biriyle başlamalı: ${STATUSES.join(', ')}`});
    if (Number(r.id.slice(4)) >= RELATIONS_FROM && !r.previous) out.push({adr: r.id, problem: '**Önceki kararlar:** satırı yok'});
    const named = r.previous?.match(/ADR-\d{4}/g) ?? [];
    const typed = rels.filter(x => x.adr === r.id).map(x => x.old);
    for (const id of named.filter(id => !typed.includes(id))) out.push({adr: r.id, problem: `${id} için "yerine geçer" ya da "değiştirir" yazılmalı`});
    for (const doc of r.closes.filter(d => d.startsWith('docs/adr/'))) out.push({adr: r.id, problem: `Kapatır başka bir ADR'yi adlandırıyor (${doc}); **Önceki kararlar:** kullanılmalı`});
  }
  for (const x of rels) {
    const old = byId.get(x.old);
    if (!old) { out.push({adr: x.adr, problem: `${x.old} yok`}); continue; }
    if (x.old >= x.adr) out.push({adr: x.adr, problem: `${x.old} daha yeni bir ADR`});
    if (x.kind === 'yerine geçer' && !old.status.startsWith(`Yerini ${x.adr} aldı`)) out.push({adr: x.old, problem: `Durum "Yerini ${x.adr} aldı" ile başlamalı`});
    if (x.kind === 'değiştirir' && !old.amendedBy.includes(x.adr)) out.push({adr: x.old, problem: `**Değiştiren:** satırı ${x.adr} içermeli`});
  }
  for (const r of all) {
    const replaced = r.status.startsWith('Yerini ');
    if (replaced !== r.file.startsWith(ARCHIVE + '/')) out.push({adr: r.id, problem: replaced ? `yerini başkası aldı; docs/adr/${ARCHIVE}/ altına taşınmalı` : `geçerli karar docs/adr/${ARCHIVE}/ altında duramaz`});
    const by = r.status.match(/^Yerini (ADR-\d{4}) aldı/)?.[1];
    if (by && !rels.some(x => x.adr === by && x.old === r.id && x.kind === 'yerine geçer')) out.push({adr: r.id, problem: `${by} **Önceki kararlar:** satırında "${r.id} yerine geçer" demiyor`});
    for (const a of r.amendedBy.filter(a => !rels.some(x => x.adr === a && x.old === r.id && x.kind === 'değiştirir'))) out.push({adr: r.id, problem: `${a} **Önceki kararlar:** satırında "${r.id} değiştirir" demiyor`});
  }
  return out;
}

// The index of decisions in force (ADR-0514), generated from the records; `npm run adr-index` rewrites it.
export const INDEX = join('docs', 'adr', 'README.md');

export function renderIndex(root: string): string {
  const all = records(root);
  const link = (r: Record) => `[${r.id}](${r.file})`;
  const current = all.filter(r => !r.status.startsWith('Yerini ')).reverse();
  const replaced = all.filter(r => r.status.startsWith('Yerini ')).reverse();
  return [
    '# Kararlar', '',
    'Bu dosya `npm run adr-index` ile üretilir; elle düzenlenmez (ADR-0514).', '',
    `## Geçerli kararlar (${current.length})`, '',
    ...current.map(r => `- ${link(r)}: ${r.title}${r.amendedBy.length ? ` (değiştiren: ${r.amendedBy.join(', ')})` : ''}${r.status.startsWith('Kabul edildi') ? '' : ` (${r.status.split(/[ (;.]/)[0]})`}`), '',
    `## Yerini başkasına bırakanlar (${replaced.length})`, '',
    ...replaced.map(r => `- ${link(r)}: ${r.title} (yerini ${r.status.match(/ADR-\d{4}/)![0]} aldı)`), '',
  ].join('\n');
}

// One number, one ADR: ADR-0439 was taken by two records written the same day (1d02560, 2f490d2), so a
// citation could not say which decision it meant (ADR-0457 renumbered the second).
export function duplicateNumbers(root: string): string[] {
  const ids = adrFiles(root).map(adrId);
  return [...new Set(ids.filter((id, i) => ids[i - 1] === id))];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--index') {
  const root = process.cwd();
  writeFileSync(join(root, INDEX), renderIndex(root));
  copyFileSync(join(root, 'CLAUDE.md'), join(root, 'AGENTS.md'));
}
