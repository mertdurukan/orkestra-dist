import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Platform compatibility notes (docs/platform-uyum.md): each row says when its three platform statuses were
// confirmed. A row is stale when a later commit names one of its ADRs or touches one of its watched paths;
// only stale rows need checking again, instead of analysing all three platforms from scratch.
export const DOC = join('docs', 'platform-uyum.md');
export type Row = {feature: string; adrs: string[]; date: string; commit: string; watched: string[]};

export function rows(root: string): Row[] {
  return readFileSync(join(root, DOC), 'utf8').split(/\r?\n/)
    .filter(line => /^\| [^|-]/.test(line) && !line.startsWith('| Özellik'))
    .map(line => {
      const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
      const [date = '', commit = ''] = cells[5].split(/\s+/);
      return {feature: cells[0], adrs: cells[1].match(/ADR-\d{4}/g) ?? [], date, commit,
        watched: [...cells[6].matchAll(/`([^`]+)`/g)].map(m => m[1])};
    });
}

// Rows whose cells do not hold an ADR that exists, a date with a commit, or watched paths that exist.
export function malformed(root: string): string[] {
  const dir = join(root, 'docs', 'adr');
  const adrs = new Set(existsSync(dir) ? readdirSync(dir).map(name => name.slice(0, 8)) : []);
  return rows(root).filter(row => !row.adrs.length || row.adrs.some(adr => !adrs.has(adr))
    || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !/^[0-9a-f]{7,40}$/.test(row.commit)
    || row.watched.some(path => !existsSync(join(root, path)))).map(row => row.feature);
}

export function stale(root: string): {row: Row; commits: string[]}[] {
  const git = (...args: string[]) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).split('\n').filter(Boolean);
  return rows(root).map(row => {
    const range = row.commit + '..HEAD';
    const named = row.adrs.length ? git('log', '--format=%h %ad %s', '--date=short', '-E',
      '--grep=' + row.adrs.map(adr => adr + '\\b').join('|'), range) : [];
    const touched = row.watched.length ? git('log', '--format=%h %ad %s', '--date=short', range, '--', ...row.watched) : [];
    return {row, commits: [...new Set([...named, ...touched])]};
  }).filter(item => item.commits.length);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('.', import.meta.url));
  const found = stale(root);
  if (!found.length) console.log('Tüm satırlar doğrulandıkları commit\'ten beri değişmedi.');
  for (const {row, commits} of found) {
    console.log(`${row.feature} (doğrulama ${row.date} ${row.commit}): ${commits.length} commit sonra`);
    for (const line of commits.slice(0, 5)) console.log('  ' + line.slice(0, 140));
  }
}
