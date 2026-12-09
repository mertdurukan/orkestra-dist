import { readFileSync } from 'node:fs';
import { SENDEN } from './awaited.mts';
import { stems } from './topics.mts';

// ADR-0493: a `Senden:` / `Your part:` block holds only what this request still needs from the user. A tool
// result that carries another chat's block (a transcript, a summary, a session's answer) hands its steps
// to the model, and the model closes its own answer with them: replay 09.12.2026, 16 of 16 runs; rule
// wording alone brought it to 3-5 of 8. The hook keeps the foreign blocks' lines it saw this turn and the
// Stop check holds an answer whose block repeats one of them.

const MAX_LINES = 30, MAX_SCAN = 300_000;

// The step lines of every block in a text: the header's rest, then numbered or bulleted lines until the block ends.
export function blockLines(text: string): string[] {
  const lines = text.split(/\r?\n/), out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!SENDEN.test(lines[i])) continue;
    const rest = lines[i].replace(SENDEN, '').trim();
    if (rest) out.push(rest);
    for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
      const line = lines[j].trim();
      if (!line) { if (/^\s*(\d+[.)]|[-*•])\s/.test(lines[j + 1] ?? '')) continue; break; }
      if (!/^(\d+[.)]|[-*•])\s/.test(line) && !/^\s{2,}/.test(lines[j])) break;
      out.push(line.replace(/^(\d+[.)]|[-*•])\s+/, ''));
    }
  }
  return out.filter(line => stems(line).length >= 3);
}

// Every string in a tool's response, up to MAX_SCAN characters.
export function responseText(response: unknown): string {
  const parts: string[] = [];
  let size = 0;
  const walk = (value: unknown) => {
    if (size >= MAX_SCAN) return;
    if (typeof value === 'string') { parts.push(value); size += value.length; }
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(response);
  return parts.join('\n').slice(0, MAX_SCAN);
}

// The session ids of this chat's own chain: itself and the chats its handoff document names (their transcripts).
export function chainIds(session: string, document: string | undefined): string[] {
  let text = '';
  try { if (document) text = readFileSync(document, 'utf8'); } catch (error) { console.error('orkestra foreign asks: ' + (error instanceof Error ? error.message : String(error))); }
  return [...new Set([session, ...(text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [])])].filter(Boolean);
}

// The foreign lines kept for the turn, newest last. A call that read this chat's own chain (its handoff
// document, its own tool results, a predecessor's transcript) carries the work's own steps, not another chat's:
// measured 01-09.12.2026, 4 of 5 matches were such reads.
export function noteForeign(kept: string[] | undefined, text: string, input = '', chain: () => string[] = () => []): string[] | undefined {
  if (!/(senden|your part)[\s*_]*:/iu.test(text)) return kept;
  if (/[\\/]handoffs[\\/]/i.test(input) || chain().some(id => input.toLowerCase().includes(id.toLowerCase()))) return kept;
  const found = blockLines(text);
  return found.length ? [...new Set([...(kept ?? []), ...found])].slice(-MAX_LINES) : kept;
}

// Shared five-letter stems: at least 3, and 40% of the shorter line. Measured on the 09.12.2026 case:
// "Claude Code'u kapatıp açın; /catchup komutu …" against "Claude Code'u kapatıp aç; bu sohbete dönüp /catchup …" share 4 of 8.
export function similar(a: string, b: string) {
  const x = new Set(stems(a)), y = new Set(stems(b));
  let shared = 0;
  for (const stem of x) if (y.has(stem)) shared++;
  return shared >= 3 && shared / Math.min(x.size, y.size) >= 0.4;
}

// The answer's last block lines that repeat a foreign line, or [] (code spans count: commands are steps too).
export function foreignAsks(answer: string | undefined, foreign: string[] | undefined): string[] {
  if (!answer || !foreign?.length) return [];
  const lines = answer.replace(/```[\s\S]*?```/g, '').split('\n');
  const at = lines.findLastIndex(line => SENDEN.test(line));
  if (at < 0) return [];
  return blockLines(lines.slice(at).join('\n')).filter(line => foreign.some(other => similar(line, other)));
}
