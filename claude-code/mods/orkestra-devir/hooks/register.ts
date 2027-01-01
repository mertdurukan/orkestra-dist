// Orkestra handoff for the Claude desktop app (ADR-0374). The orkestra hook decides the handoff,
// commits the working tree and leaves a request at
// `%USERPROFILE%/.orkestra/state/launch/claude-code/<session id>.json` (ADR-0376). This mod picks it up,
// clears this chat and goes on here with the handoff prompt (ADR-0429); when that fails it starts the
// successor session from the committed branch and archives this session. No model call: every step is
// the engine's or the desktop app's own, called by the mod.
import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Band, Left, Outside, Spent, SpentRow } from '../types'

type Request = {
  session: string; key: string; name: string; prompt: string; workspace: string
  branch: string | null; archive: boolean; at: string
  // The handoff record; the successor's prompt hook writes its key there as `successor`.
  record?: string
}
type McpText = { content?: readonly { type: string; text?: string }[]; isError?: boolean }

const BACKGROUND = 'Bu oturum, bağlamı dolan önceki sohbetin devamıdır. Devir anahtarı ilk mesajdadır; orkestra hook\'u '
  + 'devir belgesini bağlama ekler. Belge hedefi, kısıtları, kararları, değişen dosyaları ve son yanıtları birebir taşır.'

let busy = false
// A look that came while another ran (a turn end and a prompt at once, or the timer's tick), run once
// that one ends; dropped, a prompt's look was lost for good. A user's look outranks the timer's.
let again: string | null = null
// This process's `/clear` waits in the engine's queue: its record is not an abandoned one, however old (ADR-0568).
let clearing = false
// A direct start was refused in this turn: proposals go through as cards until the user's next prompt.
let cards = false
// Timer retries of a refused start, 30 s apart (the band's refresh tick).
const RETRIES = 6
// Looks a `/clear` that did not run gets before the successor session (live 01.12.2026: the engine took it
// out of its queue unrun, and the successor opened at once).
const CLEAR_TRIES = 3
const DROPPED = /removed from the queue/i
// Looks the user did not open: the app refuses a start there (live 27.11.2026).
const AUTOMATED = new Set(['timer', 'turn', 'task-notification', 'agent-message'])

function text(result: McpText) {
  return (result.content ?? []).map(part => part.text ?? '').join('\n').trim()
}

async function requestPath($: any, session?: string) {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  const id = String(session ?? await $.session.id()).replace(/[^\w.-]/g, '_')
  return `${home}/.orkestra/state/launch/claude-code/${id}.json`
}

// A call that throws (a hook refusing it, a dropped connection) is a result like any other: it is
// written to the record. A refusal shown only as a toast hid the cause of every failed desktop
// handoff for a day (live 27.11.2026: the orkestra lock refused `start_session`).
async function call($: any, server: string, tool: string, args: object): Promise<McpText> {
  try { return await $.mcp.call(server, tool, args) }
  catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] } }
}

// Start the successor, then archive this session. A `.taken.json` beside the request is written
// first, so a second look (a turn end and a prompt at once) never opens two sessions; every step
// and its result is written there.
// `trigger` names the look (prompt, turn, timer); every look that tries a start is kept in `attempts`,
// so a refused start's reason survives the retry that succeeds (live 27.11.2026: a refusal at a
// task-notification prompt was overwritten by the user's next prompt and its reason lost).
async function handoff($: any, trigger: string): Promise<void> {
  if (busy) { if (!again || again === 'timer') again = trigger; return }
  busy = true
  let entry: { attempts?: object[]; task_id?: string } = {}
  let taken = ''
  const log = async (extra: object) => { entry = { ...entry, ...extra }; if (taken) await $.fs.write(taken, JSON.stringify(entry, null, 2)) }
  try {
    const path = await requestPath($)
    taken = path.replace(/\.json$/, '.taken.json')
    if (!(await $.fs.exists(path))) return
    const request = JSON.parse(await $.fs.read(path)) as Request
    // The user wrote "burada devam": the chat stays and the handoff ends here (live 01.12.2026: a
    // successor opened two minutes after the resume and the same request ran in two chats).
    if (await resumed($, request)) {
      const prior = await $.fs.exists(taken) ? JSON.parse(await $.fs.read(taken)) : { ...request, prompt: undefined }
      if (prior.state !== 'resumed') { entry = prior; await log({ state: 'resumed', resumed: new Date(await $.clock.now()).toISOString() }) }
      return
    }
    let attempts: object[] = []
    // A failed clear stays on the record of the start that follows it.
    let carried: object = {}
    if (await $.fs.exists(taken)) {
      // A start left half way (the session went away mid-call) is tried again after two minutes; a
      // refused one at the next look: the app refuses a start in a turn another session's message
      // opened, and takes it in the user's next (live 27.11.2026). A started one never is. The timer
      // retries a refused one at most RETRIES times.
      const prior = JSON.parse(await $.fs.read(taken)) as { state?: string; taken?: string; attempts?: object[]; task_id?: string }
      // An archive the app refused while this chat had live work is tried again once it may be idle:
      // at a turn end or on the timer, never in a prompt (its own turn is the live work).
      if (prior.state === 'archive_pending') {
        if (trigger !== 'turn' && trigger !== 'timer') return
        entry = prior
        await archive($, request, log)
        return
      }
      // The app answered "archiving" but the chat is back in the list (ADR-0419; live 30.11.2026 the
      // undetached successor's notes reopened it): the app's own state decides, tried again at most RETRIES times.
      if (prior.state === 'archived') {
        if (trigger !== 'turn' && trigger !== 'timer') return
        const again = (prior as { rearchived?: number }).rearchived ?? 0
        if (again >= RETRIES || (await archivedNow($)) !== false) return
        entry = prior
        await log({ rearchived: again + 1 })
        await archive($, request, log)
        return
      }
      if (prior.state === 'clear_retry') {
        entry = prior
        await log({ taken: new Date(await $.clock.now()).toISOString(), state: 'clearing', trigger })
        $.clock.after(0, () => clearHere($, request, taken, trigger))
        return
      }
      if (prior.state === 'proposed') {
        // A card the user clicked opened the successor: its prompt hook wrote its key to the record.
        entry = prior
        if (request.record && await $.fs.exists(request.record) && JSON.parse(await $.fs.read(request.record)).successor) {
          await log({ state: 'started', via: 'card' })
          await archive($, request, log)
          return
        }
        // The user's own prompt starts it directly: the card goes first, unless the user is opening it.
        if (AUTOMATED.has(trigger)) return
        if (prior.task_id) {
          const dismissed = await call($, 'ccd_session', 'dismiss_task', { task_id: prior.task_id, reason: 'Orkestra devri doğrudan açılıyor' })
          await log({ dismiss_result: text(dismissed).slice(0, 600) })
          if (/not withdrawn|started|starting/i.test(text(dismissed))) return
        }
      }
      if (clearing && prior.state === 'clearing') return
      const age = (await $.clock.now()) - Date.parse(prior.taken ?? '')
      if (['starting', 'clearing'].includes(prior.state ?? '') ? !(age > 120000) : !['failed', 'proposed'].includes(prior.state ?? '')) return
      attempts = prior.attempts ?? []
      const { clear_failed, clear_result } = prior as { clear_failed?: boolean; clear_result?: string }
      if (clear_failed) carried = { clear_failed, clear_result }
      if (trigger === 'timer' && (prior.state === 'proposed' || attempts.length >= RETRIES)) return
    // A request no look took (live 01.12.2026: the engine started cold for the refused prompt) is the
    // timer's while fresh; an older one may be a chat the user resumed with "burada devam".
    } else if (trigger === 'timer' && !((await $.clock.now()) - Date.parse(request.at) < 120000)) return
    else {
      // ADR-0429: a fresh handoff clears this chat and goes on here with the handoff prompt. `/clear`
      // is refused inside a hook the turn waits on, so it runs from the clock, once the session is idle.
      entry = { ...request, prompt: undefined, attempts }
      await log({ taken: new Date(await $.clock.now()).toISOString(), state: 'clearing', trigger })
      $.clock.after(0, () => clearHere($, request, taken, trigger))
      return
    }
    entry = { ...request, prompt: undefined, attempts, ...carried }
    await log({ taken: new Date(await $.clock.now()).toISOString(), state: 'starting', trigger })
    // From the handoff commit's branch, so the successor starts where this chat stopped. The app
    // first refreshes that branch from `origin`; without one that fails at once and the local branch
    // is used (live 27.11.2026, 0.1 s). A refused start is tried once more without the branch.
    const start = async (label: string, extra: object, initiation = 'user_asked') => {
      const t0 = await $.clock.now()
      const result = await call($, 'ccd_session', 'start_session', {
        initiation, context: 'fresh', title: request.name,
        name: request.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'devir',
        prompt: request.prompt, background: BACKGROUND, ...extra,
      })
      const ms = (await $.clock.now()) - t0
      await log({
        [`start_${label}_ms`]: ms, [`start_${label}`]: text(result).slice(0, 600), [`start_${label}_error`]: !!result.isError,
        attempts: [...(entry.attempts ?? []), { at: new Date(t0).toISOString(), trigger, label, ms, error: !!result.isError, result: text(result).slice(0, 600) }],
      })
      return result
    }
    let started = request.branch ? await start('branch', { source_branch: request.branch }) : null
    if (!started || started.isError) started = await start('plain', {})
    if (started.isError) {
      // A turn the user did not open refuses the start and asks for a card instead ("Propose the
      // session instead (initiation "own_initiative")", live 27.11.2026): one click opens the
      // successor, the next look archives this chat, the user's next prompt opens it directly.
      if (/own_initiative/.test(text(started))) {
        let card = request.branch ? await start('card_branch', { source_branch: request.branch }, 'own_initiative') : null
        if (!card || card.isError) card = await start('card', {}, 'own_initiative')
        if (!card.isError) {
          await log({ state: 'proposed', task_id: /\btask_[0-9a-z]{6,}\b/.exec(text(card))?.[0] })
          $.ui.toast(`Orkestra: ${request.name} bir sonraki mesajınla açılır; mesajın oraya taşınır (kart da hazır).`)
          return
        }
      }
      await log({ state: 'failed' })
      $.ui.toast(`Orkestra: yeni oturum açılamadı (${text(started).slice(0, 160)}). Devir metni sohbette.`)
      return
    }
    await log({ state: 'started', successor_id: /\blocal_[0-9a-f-]{36}\b/.exec(text(started))?.[0] })
    $.ui.toast(`Orkestra: yeni oturum açıldı: ${request.name}`)
    await archive($, request, log)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try { await log({ state: 'failed', error: message.slice(0, 600) }) } catch { /* the record itself failed: the toast is all that is left */ }
    $.ui.toast(`Orkestra devri: ${message}`.slice(0, 200))
  } finally {
    busy = false
    // Every early return passes here too, so the waiting look always runs.
    const next = again
    again = null
    if (next) await handoff($, next)
  }
}

// ADR-0429: the handoff in the same chat. The mod runs `/clear` itself (live 30.11.2026: from the
// clock it cleared the chat, the engine's session id changed and the mod kept running), then submits
// the handoff prompt, whose prompt hook adds the handoff document, and names the chat after the
// successor. No model call, no card, no new session, no archive. A clear that fails or leaves the
// conversation as it was falls back to the successor session (`handoff` retries a failed record); one
// the engine dropped from its queue unrun is first tried again at the next look, CLEAR_TRIES times in all.
async function clearHere($: any, request: Request, taken: string, trigger: string) {
  const write = async (extra: object) => {
    let now = {}
    try { now = JSON.parse(await $.fs.read(taken)) } catch { now = {} }
    await $.fs.write(taken, JSON.stringify({ ...now, ...extra }, null, 2))
  }
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 600)
  try {
    const before = String(await $.session.id())
    let cleared: unknown
    clearing = true
    try { cleared = await $.command.run({ command: 'clear' }) } catch (error) { cleared = { thrown: message(error) } } finally { clearing = false }
    const after = String(await $.session.id())
    if (after === before) {
      let tries = 1
      try { tries += JSON.parse(await $.fs.read(taken)).clear_tries ?? 0 } catch { /* first try */ }
      const result = JSON.stringify(cleared ?? null).slice(0, 600)
      // Only a clear the engine dropped unrun is tried again; a refused one would be refused again.
      if (DROPPED.test(result) && tries < CLEAR_TRIES) { await write({ state: 'clear_retry', clear_tries: tries, clear_result: result }); return }
      await write({ state: 'failed', clear_failed: true, clear_tries: tries, clear_result: result })
      await handoff($, trigger)
      return
    }
    await write({ state: 'cleared', cleared_session: after })
    try { await $.prompt.submit({ text: request.prompt }) } catch (error) {
      await write({ submitted: false, submit_error: message(error) })
      $.ui.toast(`Orkestra: sohbet temizlendi ama devir istemi gönderilemedi; şunu yaz: ${request.prompt}`.slice(0, 300))
      return
    }
    const titled = await call($, 'ccd_session_mgmt', 'set_session_title', { session_id: 'self', title: request.name })
    await write({ submitted: true, titled: !titled.isError, title_result: text(titled).slice(0, 300) })
    $.ui.toast(`Orkestra: sohbet temizlendi, devir burada sürüyor: ${request.name}`)
  } catch (error) {
    try { await write({ state: 'failed', clear_failed: true, error: message(error) }) } catch { /* the toast is all that is left */ }
    $.ui.toast(`Orkestra devri (temizleme): ${message(error)}`.slice(0, 200))
  }
}

// The app's refusal of an archive while the chat has live work (an agent run, a queued message, …).
const LIVE_WORK = /still has live work|still working|mid-turn/i

// The successor is a side session of this chat, so the app tells this chat when its turns end (each a
// turn here, and archiving refused while it runs) and archives it along with this chat once it is idle
// (live 29.11.2026). Detached, it lives on its own. Its id comes from the start's answer, else from the
// family listing: the row this chat started under the handoff's name. A failed detach is only written down.
async function detach($: any, request: Request, log: (extra: object) => Promise<void>, known?: string) {
  let id = known
  if (!id) {
    const self = await ownId($)
    const listed = self ? await call($, 'ccd_session_mgmt', 'list_sessions', { linked: true, limit: 50 }) : null
    try {
      const rows = listed && !listed.isError ? JSON.parse(text(listed)) as (Linked & { title?: string })[] : []
      id = rows.find(row => row.startedBy === self && row.title === request.name && !row.isArchived)?.sessionId
    } catch { id = undefined }
  }
  if (!id) { await log({ detached: false, detach_result: 'ardıl oturum bulunamadı' }); return }
  const done = await call($, 'ccd_session_mgmt', 'detach_session', { session_id: id })
  await log({ successor_id: id, detached: !done.isError, detach_result: text(done).slice(0, 600) })
}

// Archive this chat once its successor runs; not after a failed commit (its work is only here). The
// successor is detached first. Refused for live work, it waits as `archive_pending` for the next turn
// end or timer look; live 29.11.2026 the successor's turn-end note opened a turn here and the archive,
// tried inside that turn, was refused and never tried again.
async function archive($: any, request: Request, log: (extra: object) => Promise<void>) {
  if (!request.archive) {
    await log({ archived: false, archive_result: 'commit başarısız: arşivlenmedi' })
    $.ui.toast('Orkestra: commit başarısız olduğu için bu oturum arşivlenmedi.')
    return
  }
  const prior = await recorded($, request)
  if (!prior.detached) await detach($, request, log, prior.successor_id)
  // A chat the user has on screen is left open until they leave it (ADR-0416); the timer archives it then.
  if (await onScreen($)) {
    await log({ state: 'archive_pending', archived: false, archive_result: 'ekranda: kullanıcı ayrılınca arşivlenir' })
    return
  }
  const archived = await call($, 'ccd_session_mgmt', 'archive_session', {
    session_id: 'self', reason: `Orkestra devri: ${request.name} oturumunda devam ediyor`,
  })
  const pending = !!archived.isError && LIVE_WORK.test(text(archived))
  await log({ state: !archived.isError ? 'archived' : pending ? 'archive_pending' : 'started', archived: !archived.isError, archive_result: text(archived).slice(0, 600) })
  // Live 29.11.2026: a pinned chat is kept by the app; only the record said so.
  if (archived.isError && !pending) $.ui.toast(`Orkestra: devir ${request.name} oturumunda sürüyor; bu sohbet arşivlenemedi (${text(archived).slice(0, 160)})`)
}

// Whether the app shows this chat now (a pane or a pop-out). Only the app's own "on screen" answer
// counts; an unknown layout lets the archive go to the app, which refuses an on-screen chat itself.
async function onScreen($: any) {
  const layout = await call($, 'ccd_window', 'get_window_layout', {})
  try { return !layout.isError && JSON.parse(text(layout)).this_session?.on_screen === true } catch { return false }
}

// Whether the app lists this chat as archived; undefined when it does not say.
async function archivedNow($: any): Promise<boolean | undefined> {
  const self = await call($, 'ccd_session_mgmt', 'get_session', { session_id: 'self' })
  try { const value = !self.isError && JSON.parse(text(self)).isArchived; return typeof value === 'boolean' ? value : undefined } catch { return undefined }
}

// Whether the user resumed the handed-off chat: the orkestra hook writes `old_session: resumed` to the record.
async function resumed($: any, request: Request) {
  try {
    return !!request.record && await $.fs.exists(request.record) && JSON.parse(await $.fs.read(request.record)).old_session === 'resumed'
  } catch { return false }
}

async function recorded($: any, request: Request): Promise<{ detached?: boolean; successor_id?: string }> {
  try {
    const taken = (await requestPath($)).replace(/\.json$/, '.taken.json')
    return await $.fs.exists(taken) ? JSON.parse(await $.fs.read(taken)) : {}
  } catch { return {} }
}

// The status band above the prompt: the context fill and one state, so a glance answers "is work
// going on, or can I archive this chat?". Blue: something runs. Red: the user owes an answer, a step or
// a decision. Orange: nothing runs but something is left open, and why. Green: archivable. No model call: every figure is the engine's, git's or the
// desktop app's own, read on events (turn end, a measurement, a background start or end) and every 30 s.
const band = atom({ plugin: 'orkestra-devir', key: 'band' } as const, {
  context: null, agents: 0, shells: [], children: 0, blocker: undefined, handedOff: false, open: null, prior: null, asking: false,
} as Band)

type Linked = { sessionId: string; isRunning?: boolean; isArchived?: boolean; startedBy?: string }

const LIVE = new Set(['pending', 'running', 'waiting'])
// Blockers that mean work is running, as opposed to work left open.
const RUNNING = new Set(['tur sürüyor', 'alt ajan çalışıyor', 'arka plan komutu çalışıyor', 'başlattığı sohbet çalışıyor'])
const FETCH_EVERY_MS = 120000

async function git($: any, args: string[]) {
  try { return await $.process.run(['git', ...args], { timeoutMs: 10000 }) } catch { return { exitCode: -1, stdout: '' } }
}

// ---- shared: awaited (ADR-0411) ----
// The same block is in `awaited.mts` (the hook's Stop checks read it) and in the desktop mod's
// `register.ts` (the status band); hooks.test keeps the two copies identical. Change both or neither.
// Phrases that hand the user a step, an approval or a decision (Turkish and English).
const ASKS = [
  /\bsenden\b(?!\s+(önce|sonra))/iu, /\bsenin yapman\b/iu, /\byapman gerek(?!m[eiı])/iu, /\bonay\p{L}*\s+(bekl|ver|gerek(?!m[eiı]))/iu,
  /\bkarar\p{L}*\s+(senin|sende|bekl)/iu, /\bsen(in)?\s+(karar|seçim|onay)\p{L}*/iu, /\b(bekliyorum|bekleniyor)\b/iu,
  // The formal "siz" forms (live 29.11.2026: "Giriş adımı size kalıyor" showed archivable).
  /\bsizden\b(?!\s+(önce|sonra))/iu, /\b(sana|size)\s+kal\p{L}*/iu, /\byapmanız gerek(?!m[eiı])/iu,
  /\bkarar\p{L}*\s+(sizin|sizde)/iu, /\bsizin\s+(karar|seçim|onay)\p{L}*/iu,
  /\byou('ll| will)? need to\b/i, /\byou have to\b/i, /\b(steps?|actions?) (required|for you|left to you|on your (side|end))\b/i,
  /\b(waiting|awaiting) (for )?(you|your)\b/i, /\byour (approval|decision|confirmation|go-ahead|call)\b/i,
  /\b(up|over) to you\b/i, /\bon your (side|end)\b/i, /\byazman yeterli\b/iu,
  // Live 29.11.2026: "Yapıştırmadan önce senin teyidin gerekenler" and "izin vermen gerekiyor" showed archivable.
  /\b(teyid|teyit)\p{L}*\s+gerek(?!m[eiı])/iu, /\p{L}(m[ae]n|m[ae]n[ıi]z)\s+gerek(?!m[eiı])/iu,
  // An offer awaits its yes (live 30.11.2026: "İstersen bu iki kontrolü şimdi yapayım." showed archivable).
  /(?<!\p{L})[İIiı]sterse(n|niz)(?!\p{L})/u, /(?<!\p{L})[İIiı]ster mis(in|iniz)(?!\p{L})/u, /\p{L}(ayım|eyim)\s+m[ıi](?!\p{L})/iu,
  /\b(shall|should) I\b/i, /\b(want|would you like) me to\b/i,
]
// An option line marked as the recommendation ("Önerim:", "(önerilen)", "Recommended").
const RECOMMEND = /(?<!\p{L})(önerim|önerilen|tavsiyem)(?!\p{L})\s*[:)*]|\(\s*recommended\s*\)|\brecommended\s*:|\brecommendation\s*:/iu

// A clause that says nothing is left ("senden beklenen bir şey yok") names the user without asking (live 25.12.2026:
// it showed red). One that sets a condition ("onay gelmeden yapacak bir şey yok") still asks.
const NOTHING = /(?<![^.,;:!?\n])(?!\p{L})(?![^.,;:!?\n]*\p{L}m[ae]d[ae]n(?!\p{L}))[^.,;:!?\n]*(?<!\p{L})(şey|adım|iş|işlem|karar|onay|soru)\s+(yok|kalmadı|kalmıyor|gerekm\p{L}+)(?!\p{L})[^.,;:!?\n]*/giu
const NOTHING_EN = /(?<!\p{L})(nothing|no (further |more )?(steps?|actions?|approval|decision))(?!\p{L})(?![^.,;:!?\n]*\b(until|without|unless)\b)[^.,;:!?\n]*/giu

// The header of the user's steps block: `**Senden:**`, `Senden:`, `### Your part:`.
const SENDEN = /^[\s>#*_-]*(senden|your part)[\s*_]*:[\s*_]*/iu

const plain = (line: string) => line.replace(/^[\s>#*_-]*(\d+[.)]\s*)?/, '').replace(/[\s*_:.]*$/, '').replace(/[*_]/g, '').slice(0, 80)

// What the answer leaves to the user, or null. A last line `Açık: <what is awaited>` counts; the rules
// no longer ask for it (the band already shows the state). An answer that ends with the user's steps,
// approval or decision counts too: its closing two paragraphs (code left out) are read for those phrases, and a last line
// that asks a question awaits its answer. Live 27.11.2026: "Senden iki adım: 1. … 2. …" with no
// `Açık:` line showed the chat archivable.
// `declared` is what the model itself told the app's next-step box (ADR-0579): its question, null for
// none, undefined when it told nothing. Only then are the answer's phrases read.
function awaited(answer: string, declared?: string | null): string | null {
  if (declared) return plain(declared) || 'soru cevap bekliyor'
  const lines = answer.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').trim().split('\n')
  const open = /^[\s>*_]*Açık:[\s*_]*(.+?)[\s*_.]*$/.exec(lines.at(-1) ?? '')
  if (open) return open[1].slice(0, 80)
  // The rules' closing block (KURALLAR.md 4, ADR-0428): a `Senden:` (English replies: `Your part:`) line,
  // then the user's steps. It awaits them wherever it stands; the label is its first step.
  const block = lines.findLastIndex(line => SENDEN.test(line))
  if (block >= 0) return plain([lines[block].replace(SENDEN, ''), ...lines.slice(block + 1)].find(line => plain(line)) ?? '') || 'senden adım bekliyor'
  // The rules' decision format: numbered options, one of them (or a line after them) marking the
  // recommendation. It awaits a choice wherever it stands. Live 27.11.2026 the options sat above an
  // out-of-scope note, outside the closing paragraphs, and the band said archivable. The line after the
  // options may name the option by number ("Önerim 1: …", "Recommendation (2): …"); live 27.11.2026 the
  // number before the colon hid it and the band said archivable. Bulleted options count once one
  // bullet marks the recommendation (live 29.11.2026: "- **Tarayıcı (önerim):** …" showed archivable).
  const bullets = lines.filter(line => /^\s*[-*•]\s/.test(line))
  if (bullets.length >= 2 && bullets.some(line => RECOMMEND.test(line))) return 'karar bekliyor'
  const first = lines.findIndex(line => /^\s{0,1}1[.)]\s/.test(line))
  const options = first < 0 ? [] : lines.slice(first).filter(line => /^\s{0,1}\d+[.)]\s/.test(line))
  if (options.length >= 2 && (options.some(line => RECOMMEND.test(line))
    || lines.slice(first).some(line => /^[\s>*_]*(önerim|recommendation)\p{L}*[\s*_]*(\(?\s*\d+\s*[.)]?[\s*_]*)?:/iu.test(line)))) return 'karar bekliyor'
  if (declared === null) return null
  const tail = lines.join('\n').split(/\n\s*\n/).slice(-2).join('\n').split('\n').filter(line => line.trim())
  const ask = tail.find(line => { const left = line.replace(NOTHING, '').replace(NOTHING_EN, ''); return ASKS.some(re => re.test(left)) })
  if (ask) return plain(ask) || 'yanıt senden adım bekliyor'
  const last = tail.at(-1) ?? ''
  return /\?[\s*_]*$/.test(last) ? plain(last) || 'yanıt cevap bekliyor' : null
}
// ---- end shared: awaited ----

// The band's "Commit'le" button commits on the checked-out branch by itself: git stages and commits,
// and one small model call with no chat history writes the subject from the staged diff in the
// repository's style. The chat's own model and context are never used (a chat turn carries the whole
// conversation; live 27.11.2026 the first version did that). Merging and pushing stay the chat's work
// (CLAUDE.md); hooks always run.
const SECRET = [/^\.env(\.(?!example$|sample$|template$)[^/]*)?$/i, /\.(pem|key|p12|pfx|keystore|jks)$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^credentials?[^/]*\.json$/i, /^settings\.local\.json$/i, /\.secrets?$/i]
const DIFF_CHARS = 8000
const COMMIT_MODEL = 'haiku'
const COMMIT_SYSTEM = 'You write git commit subjects. Answer with the subject line only: no quotes, no prefix, no explanation.'

type Ran = { exitCode: number; stdout: string; stderr?: string }

// Like `git` above, but a failure to run is a result with its reason, so the commit record shows it.
async function gitRun($: any, args: string[], init: object = {}): Promise<Ran> {
  try { return await $.process.run(['git', ...args], { timeoutMs: 15000, ...init }) }
  catch (error) { return { exitCode: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) } }
}

const isSecret = (path: string) => SECRET.some(re => re.test(path.split('/').at(-1) ?? path))

// The subject when no model answers: what changed, by file.
function fallbackSubject(files: readonly string[]) {
  const names = files.slice(0, 3).map(f => f.split('/').at(-1)).join(', ')
  return `${files.length} dosya güncellendi: ${names}${files.length > 3 ? ' …' : ''}`
}

// The model's reply as one subject line, or null when it gave none worth using.
function subjectOf(reply: string) {
  const line = reply.split('\n').map(l => l.trim()).find(Boolean) ?? ''
  const clean = line.replace(/^(subject|commit( message)?)\s*:\s*/i, '').replace(/^["'`]+|["'`]+$/g, '').trim()
  return clean.length >= 8 ? clean.slice(0, 400) : null
}

// Every press is written to `%USERPROFILE%/.orkestra/state/commit/<session id>.json` (the last 20): a
// toast alone would hide why a commit failed.
async function recordCommit($: any, entry: object) {
  try {
    const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
    const id = String(await $.session.id()).replace(/[^\w.-]/g, '_')
    const path = `${home}/.orkestra/state/commit/${id}.json`
    let prior: object[] = []
    try { if (await $.fs.exists(path)) prior = JSON.parse(await $.fs.read(path)) } catch { prior = [] }
    await $.fs.write(path, JSON.stringify([...prior, { at: new Date(await $.clock.now()).toISOString(), ...entry }].slice(-20), null, 2))
  } catch (error) {
    $.ui.toast(`Orkestra: commit kaydı yazılamadı (${error instanceof Error ? error.message : String(error)})`.slice(0, 200))
  }
}

async function commitWork($: any): Promise<void> {
  const fail = async (why: string, extra: object = {}) => {
    await recordCommit($, { ok: false, error: why.slice(0, 2000), ...extra })
    $.ui.toast(`Orkestra: commit'lenemedi (${why.split('\n')[0].slice(0, 160)})`)
  }
  const branch = (await gitRun($, ['branch', '--show-current'])).stdout.trim()
  if (!branch) return fail('dal yok (detached HEAD)')
  const added = await gitRun($, ['add', '-A'])
  if (added.exitCode !== 0) return fail(`git add: ${added.stderr ?? ''}`, { branch })
  const staged = (await gitRun($, ['diff', '--cached', '--name-only', '-z'])).stdout.split('\0').filter(Boolean)
  const secrets = staged.filter(isSecret)
  if (secrets.length) {
    const reset = await gitRun($, ['reset', '-q', '--', ...secrets])
    if (reset.exitCode !== 0) await gitRun($, ['rm', '-q', '--cached', '--', ...secrets])
  }
  const files = staged.filter(f => !isSecret(f))
  if (!files.length) return fail(`commit'lenecek dosya yok${secrets.length ? `; dışarıda: ${secrets.join(', ')}` : ''}`, { branch, left_out: secrets })
  const stat = (await gitRun($, ['diff', '--cached', '--stat'])).stdout.trim()
  const diff = (await gitRun($, ['diff', '--cached', '--no-color', '-U2'])).stdout
  const recent = (await gitRun($, ['log', '-5', '--format=%s'])).stdout.trim()
  const prompt = [
    'Write the subject line for this commit.',
    'Match the language, form and level of detail of the repository\'s recent subjects below; say what changed and why, in one line.',
    `Recent subjects:\n${recent || '(none)'}`,
    `Files:\n${stat}`,
    `Diff${diff.length > DIFF_CHARS ? ` (first ${DIFF_CHARS} characters)` : ''}:\n${diff.slice(0, DIFF_CHARS)}`,
  ].join('\n\n')
  let subject: string | null = null
  let model: object = {}
  try {
    const reply = await $.model.complete({ model: COMMIT_MODEL, system: COMMIT_SYSTEM, prompt, maxTokens: 200, effort: 'low', timeoutMs: 30000 })
    model = reply.isAnswered ? { usage: reply.usage } : { reason: reply.reason, status: reply.status }
    if (reply.isAnswered) subject = subjectOf(reply.text)
  } catch (error) {
    model = { reason: error instanceof Error ? error.message : String(error) }
  }
  const message = subject ?? fallbackSubject(files)
  // Hooks run: a hook that refuses leaves the changes staged and its output in the record.
  const done = await gitRun($, ['commit', '-q', '-F', '-'], { stdin: `${message}\n`, timeoutMs: 600000 })
  if (done.exitCode !== 0) return fail(`git commit: ${(done.stderr || done.stdout).trim()}`, { branch, subject: message, model, left_out: secrets })
  const hash = (await gitRun($, ['rev-parse', '--short', 'HEAD'])).stdout.trim()
  await recordCommit($, { ok: true, branch, hash, subject: message, from_model: subject !== null, files: files.length, left_out: secrets, model })
  $.ui.toast(`Orkestra: ${hash} ${branch} dalına commit'lendi: ${message}${secrets.length ? ` (dışarıda: ${secrets.join(', ')})` : ''}`.slice(0, 300))
}

// git's own answer for a folder outside any repository (English and Turkish git). Such a folder has no
// git work to leave open; live 27.11.2026 a Jira-only chat in a plain folder stayed orange as
// "git deposu değil" for good.
const NOT_REPO = /not a git repository|bir git deposu/i

// What still holds this chat open, first found; null when nothing does. Work belongs on `main` and is
// pushed (CLAUDE.md), so a dirty tree or a commit not yet on `origin/main` holds it. A folder outside
// git, or a repository with no `origin/main` to push to, holds nothing; git failing for any other
// reason holds the chat and shows git's message. `origin/main` is fetched first (at most every two
// minutes): a stale ref called work unmerged that was already on main (live 27.11.2026).
// A commit already on the local `main` is unpushed, not unmerged: live 29.11.2026 the turn-end merge
// (ADR-0380) had put 57 commits on the local `main` and the band still said "main'e alınmamış commit".
// A project with a delivery branch (`archive.branch`, ADR-0592) is measured against that local branch
// alone, by content: `orkestra deliver` pushes it, no chat does (ADR-0597).
let fetchedAt = -Infinity
async function blocker($: any, b: Band, working: boolean): Promise<Left> {
  if (working) return { why: 'tur sürüyor' }
  if (b.agents) return { why: 'alt ajan çalışıyor' }
  if (b.shells.length) return { why: 'arka plan komutu çalışıyor' }
  if (b.children) return { why: 'başlattığı sohbet çalışıyor' }
  if (b.handedOff) return null
  if (!(await $.session.turns())) return { why: 'henüz istem yok' }
  const status = await gitRun($, ['status', '--porcelain'], { timeoutMs: 10000 })
  if (status.exitCode !== 0) {
    const reason = (status.stderr ?? '').trim()
    if (NOT_REPO.test(reason)) return null
    return { why: `git okunamadı: ${reason.split('\n')[0] || `çıkış ${status.exitCode}`}`.slice(0, 60) }
  }
  const changes = status.stdout.split('\n').filter(line => line.trim()).length
  // Short reasons (user, 14.12.2026: the band wrapped): the button beside it (Commit'le, Push'la, Main'e al) names the step.
  if (changes) return { why: `${changes} değişiklik`, git: 'dirty' }
  if (b.branch) {
    // No local branch yet: origin's, as the archive delivery does. Neither readable: the work is held.
    for (const ref of [`refs/heads/${b.branch}`, `refs/remotes/origin/${b.branch}`]) {
      const missing = await git($, ['rev-list', '--count', '--cherry-pick', '--right-only', '--no-merges', `${ref}...HEAD`])
      if (missing.exitCode !== 0) continue
      const count = Number(missing.stdout.trim())
      return count ? { why: `${count} commit`, git: 'unmerged' } : null
    }
    return { why: 'commit', git: 'unmerged' }
  }
  const now = await $.clock.now()
  if (now - fetchedAt > FETCH_EVERY_MS) {
    fetchedAt = now
    await git($, ['fetch', '-q', 'origin', 'main'])
  }
  if ((await git($, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main'])).exitCode !== 0) return null
  if ((await git($, ['merge-base', '--is-ancestor', 'HEAD', 'origin/main'])).exitCode === 0) return null
  const ahead = Number((await git($, ['rev-list', '--count', 'refs/remotes/origin/main..HEAD'])).stdout.trim()) || 0
  const commits = ahead ? `${ahead} commit` : 'commit'
  if ((await git($, ['merge-base', '--is-ancestor', 'HEAD', 'refs/heads/main'])).exitCode === 0) return { why: commits, git: 'unpushed' }
  return { why: commits, git: 'unmerged' }
}

// What the band's push buttons ask the chat to do: a turn of its own, as the user's words, so the
// chat brings the work on and passes the repository's own checks before it pushes (CLAUDE.md). The
// mod never pushes by itself: a push skipping those checks would land untested work on `origin/main`.
const PUSH_PROMPT = {
  unpushed: "Push this chat's commits on the local main to origin main, following this repository's rules: run the checks it requires before pushing.",
  unmerged: "Bring this chat's commits onto main and push to origin main, following this repository's rules: rebase or fast-forward onto main and run the checks it requires before pushing.",
} as const
// With a delivery branch the work stops there: pushing it is `orkestra deliver`'s (ADR-0592).
const queuePrompt = (branch: string) =>
  `Bring this chat's commits onto the local ${branch} branch, following this repository's rules: rebase or fast-forward onto ${branch} and run the checks it requires. Do not push.`
// "Main'e al", "Dev'e al", "Develop'a al": the dative follows the name's last vowel.
const takeLabel = (branch: string) =>
  `${branch[0].toUpperCase()}${branch.slice(1)}'${/[aeiou]$/i.test(branch) ? 'y' : ''}${/[aou][^aeiou]*$/i.test(branch) ? 'a' : 'e'} al`

// This chat's own app session id, asked once. Unknown (the call failed): no chat counts as started here.
let selfId: string | null = null
async function ownId($: any) {
  if (selfId) return selfId
  const result = await call($, 'ccd_session_mgmt', 'get_session', { session_id: 'self' })
  try { selfId = result.isError ? null : (JSON.parse(text(result)) as Linked).sessionId ?? null } catch { selfId = null }
  return selfId
}

// Chats this one started: rows whose `startedBy` is this chat. The family listing also holds the chat
// that started this one; live 29.11.2026 a handoff successor took its running predecessor (started by an
// id the listing left out) for its own child, and the turn-end delegation archived the successor.
async function linkedSessions($: any) {
  const self = await ownId($)
  if (!self) return null
  const result = await call($, 'ccd_session_mgmt', 'list_sessions', { linked: true, limit: 50 })
  if (result.isError) return null
  try {
    const rows = (JSON.parse(text(result)) as Linked[]).filter(row => !row.isArchived)
    const mine = rows.filter(row => row.startedBy === self)
    return { children: mine.filter(row => row.isRunning).length, idleChildren: mine.filter(row => !row.isRunning).length }
  } catch { return null }
}

// A chat whose own work is done while the chats it started still run is archived at turn end
// (ADR-0401): its reports would only wake it for turns that re-read its whole context. Every condition
// is read, none is guessed: own work committed and on `origin/main` or the delivery branch, the answer leaves the user
// nothing, no agent or background command, no started chat idle (archiving takes idle side sessions
// with it) and none started with `wake_when_done` (this chat waits on its result). Two chats touching
// the same files is left to each one: it rebases onto main and passes the tests before it pushes.
// `session`: the engine's session id when the turn ended. A turn end that took a handoff is never
// delegated: live 01.12.2026 the handoff cleared the chat and submitted its prompt while the delegation
// listed the started chats, and the delegation archived the chat in the handoff's own turn.
async function delegate($: any, session: string) {
  if (String(await $.session.id()) !== session) return
  try {
    const taken = (await requestPath($, session)).replace(/\.json$/, '.taken.json')
    if (await $.fs.exists(taken) && JSON.parse(await $.fs.read(taken)).state !== 'resumed') return
  } catch { /* no record: no handoff */ }
  const b = await read($, band)
  if (b.handedOff || b.open || b.prior || b.asking || b.agents || b.shells.length || !b.children || b.idleChildren || b.waits) return
  if (b.blocker !== 'başlattığı sohbet çalışıyor') return
  if ((await blocker($, { ...b, children: 0 }, false)) !== null) return
  const done = await call($, 'ccd_session_mgmt', 'archive_session', {
    session_id: 'self', reason: `Orkestra: iş başlattığı ${b.children} sohbette sürüyor; bu sohbetin işi ${b.branch ? `${b.branch} dalında` : "main'de"}`,
  })
  try {
    const path = (await requestPath($)).replace(/\.json$/, '.delegated.json')
    await $.fs.write(path, JSON.stringify({ at: new Date(await $.clock.now()).toISOString(), children: b.children, archived: !done.isError, result: text(done).slice(0, 600) }, null, 2))
  } catch { /* the toast below still tells */ }
  if (done.isError) $.ui.toast(`Orkestra: iş başlatılan sohbetlerde sürüyor, bu sohbet arşivlenemedi (${text(done).slice(0, 160)})`)
}

// One refresh at a time; a request made meanwhile runs once after it, with the latest arguments, so
// a turn end is never lost behind the prompt's refresh.
let refreshing = false
let queued: [boolean, boolean] | null = null
// The seven-day window across all models; null off a subscription, where the engine gives no windows.
const weekly = (limits: { kind: string; percentUsed: number }[] | undefined) =>
  limits?.find(l => l.kind === 'seven_day')?.percentUsed ?? null
const weeklyResets = (limits: { kind: string; resetsAt?: string }[] | undefined) =>
  limits?.find(l => l.kind === 'seven_day')?.resetsAt ?? null
const fiveHour = (limits: { kind: string; percentUsed: number }[] | undefined) =>
  limits?.find(l => l.kind === 'five_hour')?.percentUsed ?? null

// External subagents (ADR-0474): the switched-on providers in the orkestra delegate file, which the
// orkestra CLI writes (switches, quota pauses, quota windows read at most every 10 minutes). A pause whose
// time has passed shows as active: the CLI clears it at its next look.
const NAMES: Record<string, string> = { gpt: 'GPT', gemini: 'Gemini', cursor: 'Cursor' }
// Pale tints, readable on a light and a dark theme.
const OUTSIDE_TINT = { working: '#8fc79a', stopped: '#e0a872' }
async function outside($: any): Promise<Outside[]> {
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  const path = `${home}/.orkestra/state/delegate.json`
  if (!(await $.fs.exists(path))) return []
  const state = JSON.parse(await $.fs.read(path))
  const now = await $.clock.now()
  return Object.keys(NAMES).filter(key => state.on?.[key]).map(key => {
    const limits = state.limits?.[key] ?? {}
    const until = state.paused?.[key]?.until
    return {
      name: NAMES[key], paused: until && Date.parse(until) > now ? until : null,
      five: limits.five_hour?.used ?? null, week: limits.weekly?.used ?? null,
      // A reset time already past belongs to a window that has emptied (Codex keeps the old one): no time.
      weekResets: ahead(limits.weekly?.resets, now),
      at: limits.at ? Date.parse(limits.at) : null,
    }
  })
}
// Tokens the chat spent (user, 14.12.2026): every token a request carried or produced, cache reads and writes
// included, so the figure grows at each step as the context is read again.
const EMPTY: Spent = { main: 0, model: null, agents: [], outside: [] }
// shortcut: the providers' own spellings of input, output, cache read and cache write (Codex's
// `cached_input_tokens` is a part of its input and stays out); a renamed field counts 0 until it is added here.
const TOKEN_KEYS = ['input_tokens', 'inputTokens', 'output_tokens', 'outputTokens', 'cache_read_input_tokens', 'cache_read_tokens',
  'cacheReadTokens', 'cache_creation_input_tokens', 'cache_write_input_tokens', 'cacheWriteTokens']
const sum = (usage: Record<string, unknown> | null | undefined) =>
  TOKEN_KEYS.reduce((n, key) => n + (Number.isFinite(usage?.[key]) ? Number(usage![key]) : 0), 0)
// "940", "12K", "3,4M".
const short = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n)

// The chat's own loop and its Claude subagents, kept in a file so a new process of the app goes on counting.
type Ledger = { sid: string; main: number; model: string | null; agents: Record<string, SpentRow> }
let ledger: Ledger | null = null
const home = async ($: any) => (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
const ledgerPath = async ($: any, sid: string) => `${await home($)}/.orkestra/state/tokens/claude-code/${sid.replace(/[^\w.-]/g, '_')}.json`
async function loadLedger($: any): Promise<Ledger> {
  const sid = String(await $.session.id())
  if (ledger?.sid === sid) return ledger
  const path = await ledgerPath($, sid)
  const kept = await $.fs.exists(path) ? JSON.parse(await $.fs.read(path)) : {}
  // Another step may have loaded it meanwhile; its count stands.
  if (ledger?.sid !== sid) ledger = { sid, main: kept.main ?? 0, model: kept.model ?? null, agents: kept.agents ?? {} }
  return ledger
}
async function account($: any, agentId: string | undefined, usage: { model: string } & Record<string, unknown>) {
  const l = await loadLedger($)
  let label = agentId
  if (agentId && !l.agents[agentId]) {
    const info = ((await $.agent.list()) as { id: string; type: string; description: string }[]).find(agent => agent.id === agentId)
    if (info) label = `${info.type} — ${info.description}`.slice(0, 60)
  }
  if (agentId) {
    const row = l.agents[agentId] ??= { name: 'Claude', label: label!, model: usage.model, tokens: 0 }
    row.tokens += sum(usage)
    row.model = usage.model
  } else {
    l.main += sum(usage)
    l.model = usage.model
  }
  await update($, band, b => ({ ...b, spent: { ...(b.spent ?? EMPTY), main: l.main, model: l.model, agents: Object.values(l.agents) } }))
  await $.fs.write(await ledgerPath($, l.sid), JSON.stringify({ main: l.main, model: l.model, agents: l.agents }))
}
// The external delegate runs (ADR-0474) this chat started, one row a run, from the orkestra delegate log.
async function delegated($: any, sid: string): Promise<SpentRow[]> {
  const path = `${await home($)}/.orkestra/state/delegate/log.ndjson`
  if (!(await $.fs.exists(path))) return []
  return String(await $.fs.read(path)).split('\n').flatMap(line => {
    let entry: any
    try { entry = JSON.parse(line) } catch { return [] }
    return entry?.event === 'run' && entry.session === sid
      ? [{ name: NAMES[entry.provider] ?? String(entry.provider), label: String(entry.level ?? ''), model: String(entry.model ?? ''), tokens: sum(entry.usage) }]
      : []
  })
}
const ahead = (iso: string | null | undefined, now: number) => iso && Date.parse(iso) > now ? iso : null
const DAYS = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt']
// A reset time as the clock shows it: "14:05" today, "Pzt 14:05" on another day.
function at(iso: string | null, now: number) {
  if (!iso) return ''
  const t = new Date(Date.parse(iso)), today = new Date(now)
  const clock = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
  return t.toDateString() === today.toDateString() ? clock : `${DAYS[t.getDay()]} ${clock}`
}
const percent = (value: number | null | undefined) => value == null ? '?' : `%${Math.round(value)}`
// The share of a window still left, from the share used.
const remaining = (used: number | null | undefined) => used == null ? '?' : `%${Math.max(0, 100 - Math.round(used))}`
// The seven-day window's use at its reset if it goes on at the average pace so far (ADR-0617); null on the
// window's first day, when one percent moves the figure by seven or more, and without a reset time ahead.
const DAY = 86400000
const atReset = (used: number, resets: string | null | undefined, now: number) => {
  const elapsed = 7 * DAY - (Date.parse(resets ?? '') - now)
  return elapsed >= DAY && elapsed < 7 * DAY ? Math.round(used * 7 * DAY / elapsed) : null
}
// A reset as day and hour only (user, 05.12.2026): "Per 15"; a week or more ahead (Cursor's monthly period) as
// its date: "28.12".
const dayHour = (iso: string, now: number) => {
  const t = new Date(Date.parse(iso))
  if (t.getTime() - now >= 7 * 86400000) return `${String(t.getDate()).padStart(2, '0')}.${String(t.getMonth() + 1).padStart(2, '0')}`
  return `${DAYS[t.getDay()]} ${String(t.getHours()).padStart(2, '0')}`
}

async function refresh($: any, working = false, withLinked = true): Promise<void> {
  if (refreshing) { queued = [working, withLinked || (queued?.[1] ?? false)]; return }
  refreshing = true
  try {
    const usage = await $.session.usage()
    const agents = ((await $.agent.list()) as { status: string }[]).filter(agent => LIVE.has(agent.status)).length
    const linked = withLinked ? (await linkedSessions($)) ?? {} : {}
    // An unreadable file keeps what the band last showed; its reason goes to the record.
    let providers: Outside[] | undefined
    try { providers = await outside($) } catch (error) { await recordCommit($, { ok: false, step: 'delegate', error: error instanceof Error ? error.message : String(error) }) }
    let l: Ledger | undefined, runs: SpentRow[] | undefined
    try {
      l = await loadLedger($)
      runs = await delegated($, l.sid)
    } catch (error) { await recordCommit($, { ok: false, step: 'tokens', error: error instanceof Error ? error.message : String(error) }) }
    // ADR-0478: the handoff point the orkestra hooks wrote at the last measurement; none: the band's own share.
    let point: Band['point'] = null
    // The project's delivery branch, in the same file (ADR-0597); unreadable: the one last read.
    let branch: Band['branch'] = null
    try {
      const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
      const path = `${home}/.orkestra/state/point/claude-code/${String(await $.session.id()).replace(/[^\w.-]/g, '_')}.json`
      if (await $.fs.exists(path)) {
        const read = JSON.parse(await $.fs.read(path))
        if (typeof read.branch === 'string' && read.branch) branch = read.branch
        if (Number.isFinite(read.point) && read.point > 0) point = { point: read.point, exempt: !!read.exempt }
      }
    } catch { branch = undefined /* unreadable: the band's own share */ }
    let handedOff = false
    try {
      const taken = (await requestPath($)).replace(/\.json$/, '.taken.json')
      if (await $.fs.exists(taken)) handedOff = ['started', 'archive_pending', 'archived'].includes(JSON.parse(await $.fs.read(taken)).state)
    } catch { /* no record: no handoff */ }
    // Only the fields read here are written, onto the band as it is now: live 01.12.2026 a band read
    // before the awaits above was written back whole, dropping a background command started meanwhile.
    await update($, band, b => {
      const next: Band = { ...b, ...linked, context: usage.context.percent ?? null, tokens: usage.context.tokens ?? null, point, branch: branch === undefined ? b.branch : branch, weekly: weekly(usage.rateLimits), weeklyResets: weeklyResets(usage.rateLimits), fiveHour: fiveHour(usage.rateLimits), agents, handedOff, outside: providers ?? b.outside,
        // The ledger as it stands now: a step counted during the reads above stays.
        spent: l && runs ? { main: l.main, model: l.model, agents: Object.values(l.agents), outside: runs } : b.spent }
      // Waiting on started chats ends when none of them is left, running or idle.
      if (withLinked && 'children' in linked && !next.children && !next.idleChildren) next.waits = false
      return next
    })
    const left = await blocker($, await read($, band), working)
    // A running turn says nothing about git: the button kind it last found stays until the next look.
    await update($, band, b => ({ ...b, blocker: left?.why ?? null, git: working ? b.git : left?.git ?? null }))
  } catch (error) {
    // The band keeps what it last showed; why goes to the record.
    await recordCommit($, { ok: false, step: 'refresh', error: error instanceof Error ? error.message : String(error) })
  } finally {
    refreshing = false
  }
  if (queued) {
    const [w, l] = queued
    queued = null
    await refresh($, w, l)
  }
}

// What the chat leaves to the user, from the transcript, so a restart reads the same. The answer is the last
// one with text: a turn a Stop hook reopened may end with none, the answer before it still on screen. Live
// 15.12.2026: "Onay verirsen … başlarım", then an empty end: read as nothing open, the chat archived itself
// (ADR-0568). The model's own statement comes first (ADR-0579): the `ask` of its last next-step box since
// the user last wrote; the box offering only to archive asks nothing.
async function openNow($: any, answer = ''): Promise<string | null> {
  const found = await $.session.messages({ last: 60 })
  const rows: { role: string; text: string; toolUses?: { tool: string; input: any; isError?: true }[] }[] = 'deny' in found ? [] : found
  const shown = answer.trim() ? answer : rows.findLast(row => row.role === 'assistant' && row.text.trim())?.text ?? ''
  let later = false
  for (const row of [...rows].reverse()) {
    const box = row.role === 'assistant' ? row.toolUses?.findLast(use => use.tool === 'mcp__ccd_turn__wrap_up' && !use.isError)?.input : null
    if (box) {
      const actions = Array.isArray(box.actions) ? box.actions : []
      const ask = actions.length && actions.every((a: any) => a?.action === 'archive') ? '' : String(box.ask ?? '').trim()
      // An empty box speaks for its own turn only; a question stays until the user writes.
      return awaited(shown, ask || (later ? undefined : null))
    }
    if (row.role !== 'user' || !row.text.trim()) continue
    // A notification or a Stop hook's feedback opens a turn too, but answers nothing.
    if (!/^\s*(<task-notification|Stop hook feedback)/.test(row.text)) break
    later = true
  }
  return awaited(shown)
}

// The request is written by a Stop hook (turn end) or a UserPromptSubmit hook (a refused prompt);
// the mod looks after both, awaiting the work inside the hook. Measured live (27.11.2026): after a
// refused prompt the mod's calls, timers included, answer as in a running turn.
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    // The session's state starts empty in a new process, so what the last answer leaves to the user is
    // read again from the transcript. Live 29.11.2026: after the app restarted, an answer ending
    // "Senden bekleyen tek adım …" showed the chat archivable.
    try {
      const open = await openNow($)
      await update($, band, b => ({ ...b, open }))
    } catch { /* the band keeps what it holds */ }
    $.clock.every(30000, async () => { await handoff($, 'timer'); await refresh($) })
    void refresh($)
    return result
  })
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if ((e as { agentId?: string }).agentId === undefined) {
      const answer = (e as { answer?: string }).answer ?? ''
      const open = await openNow($, answer).catch(() => awaited(answer))
      await update($, band, b => ({ ...b, open }))
      const session = String(await $.session.id())
      await handoff($, 'turn')
      await refresh($)
      await delegate($, session)
    } else void refresh($)
    return result
  })
  // A session the model proposes (a card: `own_initiative` or `offer`) starts at once (user's choice,
  // 27.11.2026). The app refuses that in a turn the user did not open; the model then proposes again
  // and, until the user's next prompt, the card goes through unchanged.
  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, async ($, e, next) => {
    const args = e as { initiation?: string; proposal_id?: string }
    if (cards || args.proposal_id || !['own_initiative', 'offer'].includes(args.initiation ?? '')) return next(e)
    const result = await next({ ...e, initiation: 'user_asked' } as typeof e)
    // Only the app's refusal turns cards on; an input error ("prompt is required.") does not (live 01.12.2026).
    if ('deny' in result || ((result as { isError?: boolean }).isError && /own_initiative|own words/.test(JSON.stringify(result)))) cards = true
    return result
  }).catch(($, e, next) => next(e))
  // A chat started to report back to this one (`wake_when_done`) keeps this one open.
  on('tool.call', { tool: 'mcp__ccd_session__start_session' }, async ($, e, next) => {
    const result = await next(e)
    if ((e as { wake_when_done?: boolean }).wake_when_done) await update($, band, b => ({ ...b, waits: true }))
    return result
  }).catch(($, e, next) => next(e))
  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    if (e.changed.includes('context')) await update($, band, b => ({ ...b, context: e.context.percent ?? b.context }))
    if (e.changed.includes('rateLimits')) await update($, band, b => ({ ...b, weekly: weekly(e.rateLimits) ?? b.weekly, weeklyResets: weeklyResets(e.rateLimits) ?? b.weeklyResets, fiveHour: fiveHour(e.rateLimits) ?? b.fiveHour }))
    return result
  })
  // Each answered request adds its tokens to the band as it lands; the count never holds the step back.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (result.usage) void account($, e.agentId, result.usage)
      .catch(error => recordCommit($, { ok: false, step: 'tokens', error: error instanceof Error ? error.message : String(error) }))
    return result
  })
  // A background command is followed from its start to its notification or a TaskStop. A subagent's own
  // is left to `agent.list` (the agent is `waiting` while it runs): its notification goes to the subagent,
  // never to this chat's prompt, so it stayed on the band for good (live 14.12.2026, `owned_by_subagent`).
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    if ((e as { agentId?: string }).agentId) return result
    const id = (result.result as { backgroundTaskId?: string } | undefined)?.backgroundTaskId
    if (id) await update($, band, b => ({ ...b, shells: [...b.shells.filter(s => s !== id), id], blocker: 'arka plan komutu çalışıyor' }))
    return result
  }).catch(($, e, next) => next(e))
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const result = await next(e)
    const stop = e as { task_id?: string; shell_id?: string }
    const id = stop.task_id ?? stop.shell_id
    if (id) await update($, band, b => ({ ...b, shells: b.shells.filter(s => s !== id) }))
    return result
  }).catch(($, e, next) => next(e))
  // A question waiting on the user is left open, not running, though the turn has not ended.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    await update($, band, b => ({ ...b, asking: true }))
    try { return await next(e) } finally { await update($, band, b => ({ ...b, asking: false })) }
  }).catch(($, e, next) => next(e))
  // Never gates: a failure here lets the prompt through untouched.
  on('prompt.submit', async ($, e, next) => {
    const result = await next(e)
    const event = e as { text?: string; origin?: { kind?: string } }
    if (event.origin?.kind === 'task-notification') {
      const body = event.text ?? ''
      await update($, band, b => ({ ...b, shells: b.shells.filter(id => !body.includes(id)) }))
    } else {
      cards = false
      // What the last answer left open stays until the turn this prompt opens ends (ADR-0453).
      await update($, band, b => ({ ...b, open: null, prior: b.open }))
    }
    await handoff($, event.origin?.kind ?? 'prompt')
    void refresh($, true, false)
    return result
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const b = await read($, band)
    const { Box, Text, Button } = $.ui.resolve(e)
    const parts: unknown[] = []
    const sep = () => h(Text, { dimColor: true }, ' · ')
    // Red from the context orkestra hands the chat off at (ADR-0478); the point itself is not shown (user,
    // 06.12.2026). Without a measured point: red from 24 percent.
    if (b.context !== null) {
      const at = b.point && typeof b.tokens === 'number' ? b.point : null
      const red = at ? b.tokens! >= at.point : b.context >= 24
      parts.push(h(Text, red ? { color: 'error' } : { dimColor: true }, `Bağlam %${b.context}`))
    }
    // Tokens the chat has spent so far, subagents included; a press opens one row an agent above the band.
    const spent = b.spent
    const helpers = spent ? [...spent.agents, ...spent.outside] : []
    const total = spent ? spent.main + helpers.reduce((n, row) => n + row.tokens, 0) : 0
    if (total) parts.push(h(Button, {
      key: 'tokens', label: `Token ${short(total)}`, plain: true, dimColor: true,
      onPress: async () => { await update($, band, s => ({ ...s, tokensOpen: !s.tokensOpen })) },
    }))
    const running = (e.props.isWorking && !b.asking) || b.agents > 0 || b.shells.length > 0 || b.children > 0
    // Red "Beklenen": the user owes an answer, a step or a decision; it outranks what git leaves open.
    const awaiting = b.handedOff ? null : b.asking ? 'soru cevap bekliyor' : b.open
    const left = b.handedOff ? null
      : b.blocker && b.blocker !== 'henüz istem yok' && !RUNNING.has(b.blocker) ? b.blocker : null
    const archivable = !running && !awaiting && !left && !e.props.isWorking && b.blocker === null
    // What git leaves gets its button; under red "Beklenen" its reason still stands beside it, dim, so
    // the button never shows without saying what it acts on (live 29.11.2026: a bare "Commit'le").
    const gitLeft = !running && !b.handedOff && left ? b.git ?? null : null
    // The state is a word in its colour, never a symbol (ADR-0405).
    if (running) parts.push(h(Text, { color: 'suggestion' }, 'Çalışıyor'))
    else if (awaiting) {
      parts.push(h(Text, { color: 'error' }, 'Beklenen'))
      if (gitLeft) parts.push(h(Text, { dimColor: true, wrap: 'end' }, left))
    }
    else if (left) parts.push(h(Text, { color: 'warning', wrap: 'end' }, `Açık · ${left}`))
    else if (archivable) {
      parts.push(h(Text, { color: 'success' }, b.handedOff ? 'Devredildi, arşivlenebilir ' : 'Arşivlenebilir '))
      parts.push(h(Button, {
        key: 'archive', label: 'Arşivle', plain: true, dimColor: true,
        onPress: async () => {
          const done = await call($, 'ccd_session_mgmt', 'archive_session', { session_id: 'self', reason: 'Orkestra durum bandı: iş bitti' })
          if (done.isError) $.ui.toast(`Orkestra: arşivlenemedi (${text(done).slice(0, 160)})`)
        },
      }))
    }
    // Uncommitted work offers a commit, in red "Beklenen" too: the commit does not answer the user's
    // question, but it needs no answer either. Never while work runs, which may still change files.
    const buttons: unknown[] = []
    // Committed work not on `origin/main` (or the delivery branch) offers the next step, so a commit never ends in a state with
    // no way on (live 29.11.2026). The chat does it in a turn of its own (PUSH_PROMPT).
    if (!b.committing && (gitLeft === 'unpushed' || gitLeft === 'unmerged')) {
      const kind = gitLeft
      buttons.push(h(Button, {
        key: 'push', label: kind === 'unpushed' ? "Push'la" : takeLabel(b.branch ?? 'main'), plain: true,
        onPress: async () => {
          try { await $.prompt.submit({ text: b.branch ? queuePrompt(b.branch) : PUSH_PROMPT[kind], asUser: true }) }
          catch (error) {
            await recordCommit($, { ok: false, step: kind, error: error instanceof Error ? error.message : String(error) })
            $.ui.toast(`Orkestra: istem gönderilemedi (${error instanceof Error ? error.message : String(error)})`.slice(0, 200))
          }
        },
      }))
    }
    if (!running && !b.handedOff && (gitLeft === 'dirty' || b.committing)) {
      if (b.committing) parts.push(h(Text, { dimColor: true }, "commit'leniyor…"))
      else buttons.push(h(Button, {
        key: 'commit', label: "Commit'le", plain: true,
        onPress: async () => {
          if ((await read($, band)).committing) return
          await update($, band, s => ({ ...s, committing: true }))
          try { await commitWork($) }
          catch (error) { await recordCommit($, { ok: false, error: error instanceof Error ? error.message : String(error) }) }
          finally {
            await update($, band, s => ({ ...s, committing: false }))
            await refresh($)
          }
        },
      }))
    }
    // The weekly use stands last, at the band's right end, with where this pace takes it by the reset.
    const now = await $.clock.now()
    const pace = b.weekly == null ? null : atReset(b.weekly, b.weeklyResets, now)
    const week = b.weekly == null ? null : h(Text, { dimColor: true }, `Haftalık %${Math.round(b.weekly)}${pace === null ? '' : ` (bu hızla %${pace})`}`)
    // External subagents (ADR-0474) left of the weekly use: the switched-on providers by name. A press opens
    // the limits rows above the band, with a paused one's return time, or closes them.
    const providers = b.outside ?? []
    // Each name a faint green while it can take work, a faint orange while paused (user, 07.12.2026).
    // A Button takes no color; its Text children carry it.
    const label = 'Dış: ' + providers.map(p => p.name).join(', ')
    const out = providers.length ? h(Button, {
      key: 'outside', plain: true, label,
      onPress: async () => { await update($, band, s => ({ ...s, limitsOpen: !s.limitsOpen })) },
    }, 'Dış: ', ...providers.flatMap((p, i) => [
      ...(i ? [', '] : []),
      h(Text, { color: p.paused ? OUTSIDE_TINT.stopped : OUTSIDE_TINT.working }, p.name),
    ])) : null
    const right = [out, week].filter(Boolean)
    if (!parts.length && !buttons.length && !right.length) return next(e)
    // With the weekly use shown, the archive button leaves the state line and stands with the other
    // buttons on the right of it, so the weekly use never moves to the left.
    if (right.length && archivable) buttons.unshift(parts.pop())
    const row: unknown[] = []
    parts.forEach((part, i) => {
      const isButton = !right.length && archivable && i === parts.length - 1
      if (i && !isButton) row.push(sep())
      row.push(part)
    })
    if (!right.length) buttons.forEach(button => { row.push(h(Text, {}, ' '), button) })
    // One row always: the state line gives way (its reason cut with an ellipsis), the right side never does.
    const line = h(Box, { flexDirection: 'row', flexShrink: 1, minWidth: 0 }, ...row)
    // The band spans the width: the state on the left; the providers, the weekly use and the buttons flush right.
    const view = !right.length ? line : h(Box, { flexDirection: 'row', width: '100%', justifyContent: 'space-between' }, line,
      h(Box, { flexDirection: 'row', flexShrink: 0 }, ...[...right, ...buttons].flatMap((item, i) => i ? [h(Text, {}, ' '), item] : [item])))
    // The token rows: how many subagents ran and of which kind, then the chat's own loop and one row an agent.
    const tokenRows = total && b.tokensOpen ? [
      h(Text, { dimColor: true }, `Alt ajan: ${helpers.length}${helpers.length ? ` (${[...new Set(helpers.map(r => r.name))]
        .map(name => `${name} ${helpers.filter(r => r.name === name).length}`).join(', ')})` : ''}`),
      h(Text, { dimColor: true }, `Ana sohbet${spent!.model ? ` · ${spent!.model}` : ''}: ${short(spent!.main)}`),
      ...helpers.map(r => h(Text, { dimColor: true }, `${r.name} · ${[r.label, r.model].filter(Boolean).join(' · ')}: ${short(r.tokens)}`)),
    ] : []
    if (!out || !b.limitsOpen) return (tokenRows.length ? h(Box, { flexDirection: 'column', width: '100%' }, ...tokenRows, view) : view) as ReturnType<typeof next> extends Promise<infer R> ? R : never
    // The limits rows above the band, one per provider (user, 05.12.2026: no labels, no Claude row, the share
    // left rather than used, only the weekly reset as day and hour): the five-hour then the weekly window left,
    // when the weekly one resets, and how many minutes old the figures are.
    const rows = providers.map(p => h(Text, p.paused ? { color: 'warning' } : { dimColor: true }, [
      // A window the provider does not have stays out (Cursor has only its monthly one: user, 12.12.2026).
      `${p.name}: ${p.five == null && p.week != null ? '' : `${remaining(p.five)} · `}${remaining(p.week)}${p.weekResets ? ` (${dayHour(p.weekResets, now)})` : ''}`,
      p.paused ? ` · ${at(p.paused, now)}'e dek duraklı` : '',
      p.at === null ? ' · okunmadı' : ` · ${Math.max(0, Math.round((now - p.at) / 60000))} dk`,
    ].join('')))
    const panel = h(Box, { flexDirection: 'column', width: '100%' }, ...tokenRows, ...rows, view)
    return panel as ReturnType<typeof next> extends Promise<infer R> ? R : never
  })
}
