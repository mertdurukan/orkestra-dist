// Large document reads go to a subagent (ADR-0473 C2). The main chat both reads and works: a whole
// document read lands in its context and stays there until the handoff, and the next chat reads it again
// (RNV, 41 chats 03–04.12.2026: 298 Reads, median 14.0k characters; 159 whole document reads over 12 KB
// held 76% of all Read characters; 8 documents were read again in 3–7 chats).
// PreToolUse refuses a whole read of a document over the threshold in the main chat (Read without offset or
// limit, or a shell `cat`/`Get-Content`/`type` whose output is not piped on) and names the ways that keep
// the context small: a subagent that returns a summary (its prompt carries `Document: <path>`, recorded in
// the work state document), a range read, or Grep. Subagents read freely: they are the readers.
// Code files are not documents: editing needs them read. A project sets `large_reads.max_bytes` (0: off)
// and `large_reads.extensions` in its profile.
import {existsSync, statSync} from 'node:fs';
import {extname, resolve} from 'node:path';

export const LARGE_READ_FIELDS = ['max_bytes', 'extensions'];
export const MAX_BYTES = 12000;
export const DOCUMENT_EXTENSIONS = ['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.log',
  '.html', '.htm', '.xml', '.yaml', '.yml', '.rst', '.adoc'];
type Bag = Record<string, any>;

export function validateLargeReads(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid configuration mapping');
  for (const [field, item] of Object.entries(value as Bag)) {
    if (!LARGE_READ_FIELDS.includes(field)) throw new Error('unknown or invalid setting: large_reads.' + field);
    if (field === 'max_bytes' && !(Number.isSafeInteger(item) && item >= 0)) throw new Error('invalid setting: large_reads.max_bytes');
    if (field === 'extensions' && !(Array.isArray(item) && item.length && item.every(entry => typeof entry === 'string' && /^\.[\w.-]+$/.test(entry))))
      throw new Error('invalid setting: large_reads.extensions');
  }
}
export function largeReadRules(policy: Bag | undefined) {
  const rules = policy?.large_reads ?? {};
  return {max: Number.isSafeInteger(rules.max_bytes) ? rules.max_bytes as number : MAX_BYTES,
    extensions: (Array.isArray(rules.extensions) ? rules.extensions as string[] : DOCUMENT_EXTENSIONS).map(item => item.toLowerCase())};
}
export type LargeDocument = {path: string; bytes: number; modified: number};
// The documents over the threshold among `paths` (resolved against `cwd`), or none.
export function largeDocuments(paths: string[], cwd: string, policy: Bag | undefined): LargeDocument[] {
  const {max, extensions} = largeReadRules(policy);
  if (!max) return [];
  const found: LargeDocument[] = [];
  for (const item of paths) {
    const path = resolve(cwd, item);
    if (!extensions.includes(extname(path).toLowerCase())) continue;
    try {
      const info = statSync(path);
      if (info.isFile() && info.size > max) found.push({path, bytes: info.size, modified: info.mtimeMs});
    } catch { /* a missing file is the tool's own error */ }
  }
  return found;
}
// A Read call reads the whole file when it names neither offset nor limit (PDF pages and images are not documents here).
export const wholeRead = (args: Bag | undefined) => args?.offset === undefined && args?.limit === undefined && args?.pages === undefined
  && args?.StartLine === undefined && args?.EndLine === undefined && args?.ByteOffset === undefined;
// The `Document: <path>` lines of a subagent prompt.
export function documentLines(prompt: unknown, cwd: string) {
  return [...String(prompt ?? '').matchAll(/^\s*(?:Document|Belge):\s*`?([^`\r\n]+?)`?\s*$/gim)]
    .map(match => resolve(cwd, match[1])).filter(path => existsSync(path));
}
// The text a subagent returned (Claude Code PostToolUse `tool_response` of Agent/Task).
export function agentResult(response: unknown): string {
  if (typeof response === 'string') return response;
  const value = response as Bag | undefined;
  const content = value?.content ?? value?.result ?? value?.output;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.type === 'text' ? String(part.text ?? '') : '').filter(Boolean).join('\n').trim();
  return '';
}
