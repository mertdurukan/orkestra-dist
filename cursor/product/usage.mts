// Token and cost report from Claude Code transcripts (`/maliyet`, `/teshis`): transcripts carry
// `message.usage` but no cost, so dollars are estimated from the list prices in `models.json`.
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {normalizeModel, profileFor, table} from './models.mts';

type Price = {id: string; match: string; input: number; output: number};
export type Tally = {calls: number; input: number; output: number; cacheRead: number; write5m: number; write1h: number; cost: number};
const tally = (): Tally => ({calls: 0, input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0, cost: 0});
const round = (n: number) => Math.round(n * 10000) / 10000;

// Dollar cost of one API call; null when the model has no list price.
export function callCost(model: string, u: any): number | null {
  const name = normalizeModel(model);
  const price = ((table() as any).prices as Price[] ?? []).find(p => new RegExp(p.match).test(name));
  if (!price) return null;
  // shortcut: Haiku 5.5 costs 5x (0.50 / 2.50) above 100K input tokens per call; that tier is not priced, add it if Haiku runs long contexts.
  const profile = profileFor(model), w = profile?.write, read = profile?.read ?? 0.1;
  const w5 = typeof w === 'number' ? w : w?.['300'] ?? 1.25, w1 = typeof w === 'number' ? w : w?.['3600'] ?? 2;
  const {input, cacheRead, write5m, write1h, output} = tokens(u);
  return (input + cacheRead * read + write5m * w5 + write1h * w1) * price.input / 1e6 + output * price.output / 1e6;
}

function tokens(u: any) {
  const c = u.cache_creation, all = u.cache_creation_input_tokens ?? 0;
  const write1h = c?.ephemeral_1h_input_tokens ?? 0;
  return {input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0,
    write5m: c ? c.ephemeral_5m_input_tokens ?? 0 : all, write1h};
}

function add(t: Tally, u: any, cost: number) {
  const k = tokens(u);
  t.calls++; t.input += k.input; t.output += k.output; t.cacheRead += k.cacheRead; t.write5m += k.write5m; t.write1h += k.write1h; t.cost += cost;
}

// Every transcript (main and subagent) under projects/, optionally only those changed since `since`.
function files(claudeDir: string, since = 0, session?: string) {
  const out: string[] = [], projects = join(claudeDir, 'projects');
  const walk = (dir: string, depth: number) => {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      if (name.endsWith('.jsonl')) { if (statSync(path).mtimeMs >= since) out.push(path); }
      else if (depth < 3 && (depth !== 1 || !session || name === session)) walk(path, depth + 1);
    }
  };
  if (existsSync(projects)) walk(projects, 0);
  return session ? out.filter(path => path.includes(session)) : out;
}

const share = (t: Tally) => { const all = t.input + t.cacheRead + t.write5m + t.write1h; return all ? round(t.cacheRead / all) : 0; };
const view = (t: Tally) => ({...t, cost: round(t.cost), cacheHit: share(t)});
const sorted = (m: Map<string, Tally>, limit = Infinity) =>
  [...m].sort((a, b) => b[1].cost - a[1].cost).slice(0, limit).map(([key, t]) => ({key, ...view(t)}));

export function usage(claudeDir: string, {days = 7, session, now = Date.now()}: {days?: number; session?: string; now?: number} = {}) {
  const since = session ? 0 : now - days * 86_400_000;
  const seen = new Set<string>(), total = tally(), unpriced = new Set<string>();
  const byModel = new Map<string, Tally>(), byDay = new Map<string, Tally>(), byProject = new Map<string, Tally>(), bySession = new Map<string, Tally>();
  const calls: {at: string; model: string; cost: number; context: number}[] = [];
  const errors: {at: string; tool: string; text: string}[] = [], uses = new Map<string, number>(), names = new Map<string, string>();
  const stamps: number[] = [];
  const bump = (m: Map<string, Tally>, key: string, u: any, cost: number) => { if (!m.has(key)) m.set(key, tally()); add(m.get(key)!, u, cost); };
  for (const path of files(claudeDir, since, session)) {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      const at = Date.parse(e.timestamp ?? '');
      if (!(at >= since)) continue;
      if (session) {
        if (!e.isSidechain && (e.type === 'user' || e.type === 'assistant')) stamps.push(at);
        for (const part of Array.isArray(e.message?.content) ? e.message.content : []) {
          if (part?.type === 'tool_use') {
            names.set(part.id, part.name);
            const key = part.name + ' ' + JSON.stringify(part.input);
            uses.set(key, (uses.get(key) ?? 0) + 1);
          }
          if (part?.type === 'tool_result' && part.is_error) {
            const text = typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
            errors.push({at: e.timestamp, tool: names.get(part.tool_use_id) ?? '?', text: text.slice(0, 200)});
          }
        }
      }
      const m = e.message, u = m?.usage;
      if (e.type !== 'assistant' || !u || !m.model || m.model === '<synthetic>' || seen.has(m.id)) continue;
      seen.add(m.id);
      const cost = callCost(m.model, u);
      if (cost === null) unpriced.add(m.model);
      const c = cost ?? 0;
      add(total, u, c);
      bump(byModel, m.model, u, c);
      bump(byDay, e.timestamp.slice(0, 10), u, c);
      bump(byProject, e.cwd ?? '?', u, c);
      bump(bySession, e.sessionId ?? '?', u, c);
      const k = tokens(u);
      if (session) calls.push({at: e.timestamp, model: m.model, cost: round(c), context: k.input + k.cacheRead + k.write5m + k.write1h});
    }
  }
  const report: any = {note: 'USD estimated from API list prices; on a subscription this is quota, not a bill.',
    total: view(total), byModel: sorted(byModel), unpriced: [...unpriced]};
  if (!session) return {days, ...report, byDay: [...byDay].sort().map(([key, t]) => ({key, ...view(t)})), byProject: sorted(byProject), topSessions: sorted(bySession, 10)};
  stamps.sort((a, b) => a - b);
  const gaps = stamps.slice(1).map((t, i) => ({from: new Date(stamps[i]).toISOString(), minutes: Math.round((t - stamps[i]) / 60000)})).filter(g => g.minutes > 10);
  return {session, ...report, errors, repeats: [...uses].filter(([, n]) => n >= 3).map(([call, n]) => ({call: call.slice(0, 300), times: n})),
    gaps, costliest: calls.sort((a, b) => b.cost - a.cost).slice(0, 3)};
}
