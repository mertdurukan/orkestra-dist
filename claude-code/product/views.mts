// Read-only Markdown views of a task. SQLite stays the single source; these files are rewritten
// after every change and marked read-only, so nobody edits a copy that would drift.
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { replaceWithRetry } from './fsutil.mts';

type Bag = Record<string, any>;
const NOTE = '<!-- Üretilen görünüm: elle düzenleme; kaynak görev veritabanı. -->';

// Each writer gets its own temporary file, so concurrent processes never share one. Windows refuses
// to rename onto a read-only file, and another writer may have just marked the target read-only, so
// every attempt makes the target writable again before the rename.
function write(path: string, text: string) {
  const temporary = join(dirname(path), '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temporary, text, {flag: 'wx', flush: true});
    replaceWithRetry(() => {
      if (existsSync(path)) chmodSync(path, 0o644);
      renameSync(temporary, path);
    });
    replaceWithRetry(() => chmodSync(path, 0o444));
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function renderViews(task: Bag) {
  const head = (title: string) => [`# ${task.title}: ${title}`, '', NOTE, '',
    `**İş no:** ${task.short ?? task.id}`, '', `**Revizyon:** ${task.plan_revision}`, ''];
  const summary = task.summary ?? {};
  const current = [...head('mevcut durum'),
    `**Durum:** ${task.status}, aşama ${task.phase === 'analysis' ? '1 (analiz)' : '2 (uygulama)'}`, '',
    `**Checkpoint:** ${task.checkpoint ?? 'yok'}`, '',
    `**Teşhis:** ${summary.teshis || 'yok'}`, ''].join('\n');
  const plan = [...head('plan'), ...task.criteria.map((text: string, index: number) => `${index + 1}. ${text}`), ''].join('\n');
  // ADR-0369: no per-criterion proof; a closed task ticks every item.
  const done = task.status === 'closed';
  const todo = [...head('todo'), ...task.criteria.map((text: string, index: number) =>
    `- [${done ? 'x' : ' '}] ${index + 1}. ${text}`), ''].join('\n');
  return {'mevcut_durum.md': current, 'plan.md': plan, 'todo.md': todo};
}

export function writeViews(directory: string, task: Bag) {
  const folder = join(directory, String(task.short ?? task.id));
  mkdirSync(folder, {recursive: true});
  for (const [name, text] of Object.entries(renderViews(task))) write(join(folder, name), text);
  return folder;
}
