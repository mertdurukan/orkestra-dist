import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Closed open items (ADR-0404): an ADR that closes an item a document lists as open names that document
// on a `**Kapatır:**` line; the document must then cite the ADR. P09-YUK.md kept "Açık iş: SessionStart'ı
// da sunucuya almak" after ADR-0373 had done it, and a recommendation was built on it (28.11.2026).
export type Finding = {adr: string; doc: string; problem: 'missing'|'uncited'};

export function closedItems(root: string): Finding[] {
  const dir = join(root, 'docs', 'adr');
  const findings: Finding[] = [];
  for (const name of readdirSync(dir).filter(n => /^ADR-\d+.*\.md$/.test(n)).sort()) {
    const id = name.match(/^ADR-\d+/)![0];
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
  return readdirSync(dir).filter(n => /^ADR-\d+.*\.md$/.test(n) && Number(n.slice(4, 8)) >= GAPS_FROM).sort()
    .filter(n => !/^\*\*Açtığı boşluklar:\*\*(?:[ \t]+\S.*|[ \t]*\n+[ \t]*- \S.*)$/m.test(readFileSync(join(dir, n), 'utf8')))
    .map(n => n.match(/^ADR-\d+/)![0]);
}

// One number, one ADR: ADR-0439 was taken by two records written the same day (1d02560, 2f490d2), so a
// citation could not say which decision it meant (ADR-0457 renumbered the second).
export function duplicateNumbers(root: string): string[] {
  const ids = readdirSync(join(root, 'docs', 'adr')).filter(n => /^ADR-\d+.*\.md$/.test(n)).map(n => n.match(/^ADR-\d+/)![0]).sort();
  return [...new Set(ids.filter((id, i) => ids[i - 1] === id))];
}
