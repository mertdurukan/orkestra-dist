// Project memory (ADR-0447): the decisions the user made in a repository's chats, kept for its later chats.
// A decision is a `Senden:` / `Your part:` block with lettered options (KURALLAR.md 5) and the user's
// next prompt, both verbatim from the chat (as ADR-0446 carries them in a handoff): no model call, no
// model-written record, the choice is not interpreted. One Markdown file per repository (its worktrees
// share it), under the root's state folder; the user can read, edit or delete it.
// Recall: a chat's first prompt gets the entries whose words it shares, newest first, within a budget.
import {appendFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {basename, dirname, join} from 'node:path';
import {digest, redact} from './state.mts';
import {stems} from './topics.mts';
import {ASKED_CHARS} from './handoff.mts';

export const ANSWER_CHARS = 600, RECALL_ENTRIES = 3, RECALL_BUDGET = 2500;
const OPTION = /\*\*[A-Z]\)\*\*/;
const HEADER = /^.*\*\*(?:Senden|Your part):\*\*/m;
const ENTRY = '\n## ';
const clip = (text: string, max: number) => text.length > max ? text.slice(0, max) + ' […]' : text;

// The repository's memory file; `common` is its shared git folder (`<repo>/.git`).
export function memoryFile(root: string, common: string) {
  const repo = basename(dirname(common)).replace(/[^\p{L}\p{N}._-]+/gu, '-') || 'repo';
  return join(root, 'state', 'memory', repo + '-' + digest([common.toLowerCase().replaceAll('\\', '/')]).slice(0, 8) + '.md');
}
// The decision an answer asks for: its last `Senden:` block, when that block lists lettered options.
export function decisionBlock(answer: string | undefined) {
  const at = answer ? answer.search(HEADER) : -1;
  if (at < 0) return null;
  const last = answer!.slice(at).split(/\n(?=.*\*\*(?:Senden|Your part):\*\*)/).at(-1)!.trim();
  return OPTION.test(last) ? clip(last, ASKED_CHARS) : null;
}
export function recordDecision(file: string, entry: {asked: string; answer: string; title?: string; at: number}) {
  const answer = entry.answer.replace(/<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ').trim();
  if (!answer) return false;
  const day = new Date(entry.at).toISOString().slice(0, 10);
  const quoted = redact(entry.asked).split('\n').map(line => '> ' + line).join('\n');
  const text = ENTRY + day + (entry.title ? ' · ' + entry.title.replace(/\s+/g, ' ').slice(0, 80) : '') + '\n\n'
    + quoted + '\n\n**Cevap:** ' + redact(clip(answer.replace(/\s+/g, ' '), ANSWER_CHARS)) + '\n';
  mkdirSync(dirname(file), {recursive: true});
  if (!existsSync(file)) appendFileSync(file, '# Proje hafızası\n\nKullanıcının bu depodaki sohbetlerde verdiği kararlar, birebir (ADR-0447). Düzenlenebilir, silinebilir.\n');
  appendFileSync(file, text);
  return true;
}
// Entries that share at least two words (stems) and a third of the prompt's words: the best matches
// (newer first on a tie), as many as fit the budget; null when none.
export function recall(file: string, prompt: string, budget = RECALL_BUDGET) {
  if (!existsSync(file)) return null;
  const wanted = new Set(stems(prompt));
  if (wanted.size < 2) return null;
  const entries = readFileSync(file, 'utf8').split(ENTRY).slice(1).map((text, index) => {
    const shared = new Set(stems(text).filter(stem => wanted.has(stem))).size;
    return {text: '## ' + text.trim(), index, shared};
  }).filter(item => item.shared >= 2 && item.shared / wanted.size >= 1 / 3)
    .sort((a, b) => b.shared - a.shared || b.index - a.index);
  const chosen: typeof entries = [];
  let used = 0;
  for (const item of entries.slice(0, RECALL_ENTRIES)) {
    if (used + item.text.length > budget) break;
    chosen.push(item); used += item.text.length;
  }
  // Oldest first, so a later decision reads after the one it overrides.
  return chosen.length ? chosen.sort((a, b) => a.index - b.index).map(item => item.text).join('\n\n') : null;
}
