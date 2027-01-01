import { expect, mock, test } from 'claude-code/testing'

// The external providers' faint tints (register.ts `OUTSIDE_TINT`).
const WORKING = '#8fc79a', STOPPED = '#e0a872'

const BAND = { plugin: 'orkestra-devir', component: 'AbovePrompt', requestId: 'band' } as const
const props = (isWorking = false) => ({
  hasSurvey: false, isCollapsed: false, isWorking, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 },
})

// What the orkestra hooks leave for the band in a project whose `archive.branch` is `dev`.
const POINT = 'C:/home/.orkestra/state/point/claude-code/s1.json'
const DEV = JSON.stringify({ context: 84000, point: 300000, exempt: false, branch: 'dev' })

const END = { answer: 'ok', reason: 'answer' } as any

type World ={
  // `onMain`: the commits not on `origin/main` are on the local `main` (unpushed, not unmerged).
  dirty?: boolean; merged?: boolean; onMain?: boolean; linked?: object[]
  // The folder outside git, git failing otherwise, or a repository without `origin/main`.
  repo?: 'none' | 'broken'; noOrigin?: boolean; agents?: object[]; calls?: string[]; git?: string[]; prompts?: any[]
  // The commit button's git and model: what is staged, what the model answers, how `git commit` ends.
  staged?: string[]; reply?: object; commitExit?: number; commits?: { argv: string[]; stdin?: string }[]
  models?: any[]; writes?: { path: string; text: string }[]; toasts?: string[]
  // Files by path (the handoff request and its record); `refuse` answers start_session with an error.
  files?: Record<string, string>; refuse?: string; dismiss?: string
  // The context fill the band shows, in percent (42 when unset).
  percent?: number
  // The context's tokens (84000 when unset).
  tokens?: number
  // The seven-day window's use, in percent (unset: off a subscription, no windows).
  weekly?: number
  // When that window resets (unset: the app does not say).
  weeklyResets?: string
  // The model's own start_session calls: the initiation each reached the app with; `refuseStart`
  // answers a direct start with an error.
  starts?: string[]; refuseStart?: string
  // `archive_session` answers with this error (a pinned chat the app keeps).
  refuseArchive?: string
  // The reasons `archive_session` was called with.
  reasons?: string[]
  // `get_window_layout`: whether this chat is on screen (unset: no layout answer).
  onScreen?: boolean
  // The direct start's answer names this session id; `detached` collects detach_session's targets.
  startedId?: string; detached?: string[]
  // `get_session` self's `isArchived` (unset: the app does not say).
  isArchived?: boolean
  // The chat's commits in a project with the delivery branch `dev` (ADR-0597), unpushed all: `on` the local `dev`
  // as they are, or as an `equal` patch under another id. `noDev`: the repository has no local `dev`.
  work?: ('on' | 'equal' | 'new')[]; noDev?: boolean
  // The transcript's newest rows, as `$.session.messages` returns them.
  messages?: { role: 'user' | 'assistant'; text: string; toolUses: object[] }[]
  // `/clear` (ADR-0429): `clears` lets it start a new conversation (the session id becomes `s2`);
  // unset, the command is refused. `commands` collects the commands run; `sid` is the session id now.
  // `drops`: that many clears first leave the engine's queue unrun (live 01.12.2026).
  clears?: boolean; commands?: string[]; sid?: string; titles?: string[]; drops?: number
  // `/clear` stays in the engine's queue until this settles.
  queued?: Promise<void>
  // `agent.list` answers once this settles: a refresh held in flight.
  gate?: Promise<void>
}

// On macOS and Linux the engine takes `C:/…` for a relative path and puts the folder before it.
const slash = (path: string) => path.replace(/\\/g, '/').replace(/^.*\/(?=C:\/)/, '')

function engine(on: any, world: World) {
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1000000, tokens: world.tokens ?? 84000, percent: world.percent ?? 42 }, rateLimits: world.weekly === undefined ? [] : [{ kind: 'five_hour', percentUsed: 3 }, { kind: 'seven_day', percentUsed: world.weekly, resetsAt: world.weeklyResets }] } }))
  on('session.turns', () => ({ value: 3 }))
  on('session.id', () => ({ value: world.sid ?? 's1' }))
  on('command.run', async (_: any, e: any) => {
    world.commands?.push(e.command)
    await world.queued
    // A hook that throws is skipped here, so the drop's reason comes back as the answer, the session unchanged.
    if (world.drops) { world.drops--; return { text: 'the command was removed from the queue before it ran' } }
    if (!world.clears) throw new Error('refused: /clear')
    world.sid = 's2'
    return { text: '' }
  })
  on('session.messages', () => ({ value: world.messages ?? [] }))
  on('env.get', () => ({ value: 'C:/home' }))
  // The engine hands paths on in the platform's form (backslashes on Windows).
  on('fs.exists', (_: any, e: any) => ({ value: slash(e.path) in (world.files ?? {}) }))
  on('fs.read', (_: any, e: any) => ({ value: world.files?.[slash(e.path)] ?? '' }))
  on('agent.list', async () => { await world.gate; return { value: world.agents ?? [] } })
  on('process.run', (_: any, e: any) => {
    const argv = e.argv as string[]
    world.git?.push(argv[1])
    if (argv[1] === 'status' && world.repo === 'none')
      return { value: { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' } }
    if (argv[1] === 'status' && world.repo === 'broken')
      return { value: { exitCode: 128, stdout: '', stderr: "fatal: detected dubious ownership in repository at 'C:/w'\n" } }
    if (argv[1] === 'status') return { value: { exitCode: 0, stdout: world.dirty ? ' M a.ts\n' : '', stderr: '' } }
    if (argv[1] === 'rev-parse' && argv.includes('--verify'))
      return { value: { exitCode: world.noOrigin ? 1 : 0, stdout: '', stderr: '' } }
    if (argv[1] === 'fetch') return { value: { exitCode: 0, stdout: '', stderr: '' } }
    const ok = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '' } })
    if (argv[1] === 'branch') return ok('feature\n')
    if (argv[1] === 'add' || argv[1] === 'reset') { world.commits?.push({ argv }); return ok() }
    if (argv[1] === 'diff' && argv.includes('--name-only')) return ok((world.staged ?? []).join('\0'))
    if (argv[1] === 'diff') return ok(argv.includes('--stat') ? ' a.ts | 2 +-' : '+const a = 2\n-const a = 1')
    if (argv[1] === 'log') return ok('Durum bandı: eski konu\n')
    if (argv[1] === 'rev-parse') return ok('abc1234\n')
    if (argv[1] === 'rev-list' && argv.at(-1)!.endsWith('/dev...HEAD')) {
      if (world.noDev && argv.at(-1) === 'refs/heads/dev...HEAD') return { value: { exitCode: 128, stdout: '', stderr: 'fatal: bad revision' } }
      return ok(`${(world.work ?? []).filter(commit => commit === 'new' || commit === 'equal' && !argv.includes('--cherry-pick')).length}\n`)
    }
    if (argv[1] === 'rev-list') return ok('3\n')
    if (argv[1] === 'merge-base' && argv.at(-1) === 'refs/heads/main') return { value: { exitCode: world.onMain ? 0 : 1, stdout: '', stderr: '' } }
    if (argv[1] === 'commit') {
      world.commits?.push({ argv, stdin: e.init?.stdin })
      if (world.commitExit) return { value: { exitCode: world.commitExit, stdout: '', stderr: 'hook: tests failed' } }
      world.dirty = false
      return ok()
    }
    return { value: { exitCode: world.merged === false ? 1 : 0, stdout: '', stderr: '' } }
  })
  on('mcp.call', (_: any, e: any) => {
    world.calls?.push(e.tool)
    if (e.tool === 'start_session' && world.refuse && e.args?.initiation !== 'own_initiative') return { value: { isError: true, content: [{ type: 'text', text: world.refuse }] } }
    if (e.tool === 'start_session' && e.args?.initiation === 'own_initiative')
      return { value: { content: [{ type: 'text', text: 'Proposed (task_id: task_ab12cd34)' }] } }
    if (e.tool === 'start_session' && world.startedId) return { value: { content: [{ type: 'text', text: `Started (session ${world.startedId})` }] } }
    if (e.tool === 'detach_session') world.detached?.push(e.args?.session_id)
    if (e.tool === 'set_session_title') world.titles?.push(e.args?.title)
    if (e.tool === 'dismiss_task') return { value: { content: [{ type: 'text', text: world.dismiss ?? 'Withdrawn.' }] } }
    if (e.tool === 'archive_session') world.reasons?.push(e.args?.reason)
    if (e.tool === 'archive_session' && world.refuseArchive) return { value: { isError: true, content: [{ type: 'text', text: world.refuseArchive }] } }
    if (e.tool === 'get_window_layout' && world.onScreen !== undefined)
      return { value: { content: [{ type: 'text', text: JSON.stringify({ this_session: { on_screen: world.onScreen } }) }] } }
    if (e.tool === 'get_session') return { value: { content: [{ type: 'text', text: JSON.stringify({ sessionId: 'local_self', isArchived: world.isArchived }) }] } }
    if (e.tool === 'list_sessions') return { value: { content: [{ type: 'text', text: JSON.stringify(world.linked ?? []) }] } }
    return { value: { content: [{ type: 'text', text: 'ok' }] } }
  })
  on('ui.toast', (_: any, e: any) => { world.toasts?.push(e.text); return { value: undefined } })
  on('fs.write', (_: any, e: any) => {
    world.writes?.push({ path: e.path, text: e.text })
    if (world.files) world.files[slash(e.path)] = e.text
    return { value: undefined }
  })
  on('model.complete', (_: any, e: any) => {
    world.models?.push(e)
    return { value: world.reply ?? { isAnswered: true, text: 'Durum bandı: Commit\'le düğmesi git ile commit\'ler\n', usage: {} } }
  })
  on('turn.complete', () => ({ text: 'ok' }))
  on('prompt.submit', (_: any, e: any) => { world.prompts?.push(e); return { text: e.text } })
  on('tool.call', (_: any, e: any) => {
    if (e.tool !== 'mcp__ccd_session__start_session') return { result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bash-7' } }
    world.starts?.push(e.initiation)
    if (world.refuseStart && e.initiation === 'user_asked') return { result: { content: [{ type: 'text', text: world.refuseStart }] }, isError: true }
    return { result: { content: [{ type: 'text', text: 'ok' }] } }
  })
  return mock.clock(on)
}

async function texts($: any, surface: 'terminal' | 'desktop', working = false) {
  const ui = await $.ui.mount({ ...BAND, surface, props: props(working) })
  const all = await ui.findAll({ type: 'Text' })
  return { ui, line: all.map((t: any) => t.text).join('') }
}

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: a running chat it started shows working; once done the chat can be archived`, async ($, on) => {
    const world: World = { calls: [], linked: [
      { sessionId: 'local_a', isRunning: true, startedBy: 'local_self' },
      { sessionId: 'local_b', isRunning: false, startedBy: 'local_self' },
    ] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    const { ui, line } = await texts($, surface)
    expect(line).toContain('Bağlam %42')
    expect(line).toContain('Çalışıyor')
    expect(line).not.toContain('bağlı sohbet')
    await ui.unmount()

    world.linked = [{ sessionId: 'local_b', isRunning: false, startedBy: 'local_self' }]
    await $.turn.complete(END)
    await clock.settle()
    const after = await texts($, surface)
    expect(after.line).toContain('Arşivlenebilir')
    expect(line + after.line).not.toMatch(/[✓✗●]/)
    await after.ui.press({ key: 'archive' })
    expect(world.calls).toContain('archive_session')
    await after.ui.unmount()
  })

  test(`${surface}: the context fill turns red from 24 percent`, async ($, on) => {
    const world: World = {}
    const clock = engine(on, world)
    for (const [percent, color] of [[23, undefined], [24, 'error'], [42, 'error']] as const) {
      world.percent = percent
      await $.turn.complete(END)
      await clock.settle()
      const ui = await $.ui.mount({ ...BAND, surface, props: props() })
      const [context] = await ui.findAll({ type: 'Text', text: /Bağlam/ })
      expect(context.text).toBe(`Bağlam %${percent}`)
      expect(context.props.color).toBe(color)
      await ui.unmount()
    }
  })

  // ADR-0478, live a0b361c7 05.12.2026: red at 24% (1M window) told nothing; the chat handed off at its 210,570
  // ceiling, or as a successor that read the work back in at 217,730, 30k before the 247,730 compaction.
  // User, 06.12.2026: the handoff point itself is not shown.
  test(`${surface}: the context turns red at the handoff point orkestra measured`, async ($, on) => {
    const world: World = { files: {} }
    const clock = engine(on, world)
    const cases = [
      [180_000, { point: 210_570, exempt: false }, undefined, 'Bağlam %18'],
      [215_000, { point: 210_570, exempt: false }, 'error', 'Bağlam %21'],
      [215_000, { point: 217_730, exempt: true }, undefined, 'Bağlam %21'],
      [230_000, { point: 217_730, exempt: true }, 'error', 'Bağlam %23'],
    ] as const
    for (const [tokens, point, color, text] of cases) {
      world.tokens = tokens
      world.percent = Math.floor(tokens / 10_000)
      world.files!['C:/home/.orkestra/state/point/claude-code/s1.json'] = JSON.stringify({ context: tokens, ...point })
      await $.turn.complete(END)
      await clock.settle()
      const ui = await $.ui.mount({ ...BAND, surface, props: props() })
      const [context] = await ui.findAll({ type: 'Text', text: /Bağlam/ })
      expect(context.text).toBe(text)
      expect(context.props.color).toBe(color)
      await ui.unmount()
    }
  })

  test(`${surface}: the weekly use stands last, only on a subscription`, async ($, on) => {
    const world: World = {}
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    const off = await texts($, surface)
    expect(off.line).not.toContain('Haftalık')
    await off.ui.unmount()

    world.weekly = 14.4
    await $.turn.complete(END)
    await clock.settle()
    const on_ = await texts($, surface)
    expect(on_.line).toContain('Bağlam %42')
    expect(on_.line.trimEnd().endsWith('Haftalık %14')).toBe(true)
    // Flush right: the band spans the width and pushes the weekly use to its far end.
    const [outer] = await on_.ui.findAll({ type: 'Box' })
    expect(outer.props.width).toBe('100%')
    expect(outer.props.justifyContent).toBe('space-between')
    // The archive button stands right of the weekly use, never pushing it to the left.
    const right = outer.children[1]
    const order = right.children.map((c: any) => c.type === 'Button' ? c.type : c.children.join(''))
    expect(order).toEqual(['Haftalık %14', ' ', 'Button'])
    expect((await on_.ui.findAll({ type: 'Button' })).map((b: any) => b.key)).toEqual(['archive'])
    await on_.ui.unmount()
  })

  test(`${surface}: the weekly use tells where this pace takes it by the reset (ADR-0617)`, async ($, on) => {
    const world: World = { weekly: 13 }
    const clock = engine(on, world)
    const HOUR = 3600000
    for (const [left, used, end] of [[130, 13, 'Haftalık %13 (bu hızla %57)'], [84, 70, 'Haftalık %70 (bu hızla %140)'],
      [144, 5, 'Haftalık %5 (bu hızla %35)'], [145, 5, 'Haftalık %5'], [-1, 90, 'Haftalık %90']] as const) {
      world.weekly = used
      world.weeklyResets = new Date(clock.now() + left * HOUR).toISOString()
      await $.turn.complete(END)
      await clock.settle()
      const view = await texts($, surface)
      expect(view.line.trimEnd().endsWith(end)).toBe(true)
      await view.ui.unmount()
    }
  })

  test(`${surface}: external providers stand left of the weekly use; a press opens their limits rows`, async ($, on) => {
    const world: World = { weekly: 14.4, files: {} }
    const clock = engine(on, world)
    const now = clock.now(), later = new Date(now + 2 * 3600000)
    const hhmm = `${String(later.getHours()).padStart(2, '0')}:${String(later.getMinutes()).padStart(2, '0')}`
    const DELEGATE = 'C:/home/.orkestra/state/delegate.json'
    world.files![DELEGATE] = JSON.stringify({ on: { gpt: true, gemini: false },
      limits: { gpt: { five_hour: { used: 5, resets: new Date(now - 3600000).toISOString() }, weekly: { used: 8, resets: later.toISOString() },
        at: new Date(now - 54 * 60000).toISOString() } } })
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    const buttons = await view.ui.findAll({ type: 'Button' })
    expect(buttons.map((b: any) => b.key)).toEqual(['outside', 'archive'])
    expect(buttons[0].props.label).toBe('Dış: GPT')
    // User, 07.12.2026: each name a faint green while it can take work, a faint orange while paused.
    const tint = async (ui: any) => (await ui.findAll({ type: 'Text' })).find((t: any) => t.text === 'GPT')?.props.color
    expect(await tint(view.ui)).toBe(WORKING)
    expect(view.line).not.toContain('5 saat')
    await view.ui.press({ key: 'outside' })
    await clock.settle()
    const open = (await view.ui.findAll({ type: 'Text' })).map((t: any) => t.text).join('')
    // No labels and no Claude row; the share left; only the weekly reset, as day and hour; the age in minutes.
    const dayHour = `${['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'][later.getDay()]} ${String(later.getHours()).padStart(2, '0')}`
    expect(open).toContain(`GPT: %95 · %92 (${dayHour}) · 54 dk`)
    expect(open).not.toContain('Claude:')
    await view.ui.unmount()

    // Cursor has only its monthly period: no "?" for a five-hour window, the reset as a date.
    const month = new Date(now + 16 * 86400000)
    world.files![DELEGATE] = JSON.stringify({ on: { cursor: true },
      limits: { cursor: { weekly: { used: 0, resets: month.toISOString() }, at: new Date(now).toISOString() } } })
    await $.turn.complete(END)
    await clock.settle()
    // The rows stay open from the press above.
    const cursor = await texts($, surface)
    const date = `${String(month.getDate()).padStart(2, '0')}.${String(month.getMonth() + 1).padStart(2, '0')}`
    expect((await cursor.ui.findAll({ type: 'Text' })).map((t: any) => t.text).join('')).toContain(`Cursor: %100 (${date}) · 0 dk`)
    await cursor.ui.unmount()

    // A provider out of quota keeps its bare name, tinted orange; off, it leaves the band.
    world.files![DELEGATE] = JSON.stringify({ on: { gpt: true }, paused: { gpt: { until: later.toISOString(), reason: 'quota' } } })
    await $.turn.complete(END)
    await clock.settle()
    const paused = await texts($, surface)
    const [button] = await paused.ui.findAll({ type: 'Button' })
    expect(button.props.label).toBe('Dış: GPT')
    expect(await tint(paused.ui)).toBe(STOPPED)
    await paused.ui.unmount()
    world.files![DELEGATE] = JSON.stringify({ on: { gpt: false } })
    await $.turn.complete(END)
    await clock.settle()
    const off = await texts($, surface)
    expect((await off.ui.findAll({ type: 'Button' })).map((b: any) => b.key)).toEqual(['archive'])
    await off.ui.unmount()
  })

  // User, 14.12.2026: the tokens the chat spent stand right of the context fill and grow at each answered
  // request; a press lists the subagents, Claude's and the external delegate runs, each with its tokens.
  test(`${surface}: the spent tokens grow at each step and break down by agent`, async ($, on) => {
    const LOG = 'C:/home/.orkestra/state/delegate/log.ndjson'
    const LEDGER = 'C:/home/.orkestra/state/tokens/claude-code/s1.json'
    const world: World = { files: { [LOG]: [
      { event: 'run', provider: 'gpt', model: 'gpt-6.2-sol medium', level: 'complex', session: 's1',
        usage: { input_tokens: 1_000_000, cached_input_tokens: 900_000, output_tokens: 5_000 } },
      { event: 'run', provider: 'cursor', model: 'gemini-4-neon-medium', level: 'standard', session: 'other', usage: { inputTokens: 9 } },
    ].map(entry => JSON.stringify(entry)).join('\n') + '\nnot json\n' },
    agents: [{ id: 'a1', type: 'Explore', description: 'Find X', status: 'completed' }] }
    const clock = engine(on, world)
    let usage: object | null = null
    on('turn.step', async function* () {
      return { turnId: 't', index: 0, answer: '', toolUses: [], stopReason: 'end_turn', usage }
    })
    // A step's stream read to its end, as the engine reads it.
    const step = async (agentId?: string) => {
      const stream = $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, agentId })
      for await (const _ of stream) { /* no chunks */ }
      await stream.result
      await clock.settle()
    }
    await $.turn.complete(END)
    await clock.settle()
    const before = await texts($, surface)
    expect((await before.ui.findAll({ type: 'Button' })).find((b: any) => b.key === 'tokens')?.props.label).toBe('Token 1,0M')
    await before.ui.unmount()

    usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0, model: 'claude-opus-5-6' }
    await step()
    usage = { input_tokens: 1500, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-sonnet-5-5' }
    await step('a1')
    const view = await $.ui.mount({ ...BAND, surface, props: props() })
    const [tokens] = (await view.findAll({ type: 'Button' })).filter((b: any) => b.key === 'tokens')
    expect(tokens.props.label).toBe('Token 1,1M')
    await view.press({ key: 'tokens' })
    await clock.settle()
    const rows = (await view.findAll({ type: 'Text' })).map((t: any) => t.text)
    expect(rows).toContain('Alt ajan: 2 (Claude 1, GPT 1)')
    expect(rows).toContain('Ana sohbet · claude-opus-5-6: 51K')
    expect(rows).toContain('Claude · Explore — Find X · claude-sonnet-5-5: 2K')
    expect(rows).toContain('GPT · complex · gpt-6.2-sol medium: 1,0M')
    expect(rows.join('')).not.toContain('Cursor')
    await view.unmount()
    // The ledger outlives the app's process.
    expect(JSON.parse(world.files![LEDGER]).main).toBe(51_200)
  })

  test(`${surface}: a turn in progress shows working`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface, true)
    expect(view.line).toContain('Çalışıyor')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  test(`${surface}: a background command holds the chat until its notification`, async ($, on) => {
    const world: World = {}
    const clock = engine(on, world)
    await $.tool.call({ tool: 'Bash', command: 'sleep 99', run_in_background: true } as any)
    await $.turn.complete(END)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Çalışıyor')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()

    await $.prompt.submit({ text: '<task-notification><task-id>bash-7</task-id><status>completed</status></task-notification>', origin: { kind: 'task-notification' } } as any)
    await $.turn.complete(END)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).not.toContain('Çalışıyor')
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 14.12.2026: a subagent's command went to the background; its notification went to the subagent,
  // so the band said "Çalışıyor" after everything had ended. The agent's own status covers it.
  test(`${surface}: a subagent's background command ends with the subagent`, async ($, on) => {
    const world: World = { agents: [{ id: 'a1', status: 'waiting' }] }
    const clock = engine(on, world)
    await $.tool.call({ tool: 'Bash', command: 'find /', agentId: 'a1' } as any)
    await $.turn.complete(END)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Çalışıyor')
    await view.ui.unmount()

    world.agents = [{ id: 'a1', status: 'completed' }]
    await $.turn.complete(END)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).not.toContain('Çalışıyor')
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 01.12.2026: `sleep 180` ran in the background and the band said "Arşivlenebilir"; a refresh
  // in flight wrote back the band it had read before the command started, dropping the command.
  test(`${surface}: a background command started during a refresh still holds the chat`, async ($, on) => {
    let release = () => {}
    const world: World = { gate: new Promise<void>(r => { release = r }) }
    const clock = engine(on, world)
    await $.prompt.submit({ text: 'go' } as any)
    await $.tool.call({ tool: 'Bash', command: 'sleep 180', run_in_background: true } as any)
    release()
    await clock.settle()
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Çalışıyor')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  test(`${surface}: uncommitted or unmerged work keeps the chat going, with the reason`, async ($, on) => {
    const world: World = { dirty: true, git: [] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Açık · 1 değişiklik')
    // User, 14.12.2026: "5 değişiklik commit edilmemiş" wrapped the band; the reason is short and cut, never wrapped.
    expect(view.line).not.toContain('commit edilmemiş')
    expect((await view.ui.findAll({ type: 'Text' })).find((t: any) => t.text?.startsWith('Açık'))?.props.wrap).toBe('end')
    await view.ui.unmount()

    world.dirty = false
    world.merged = false
    await $.turn.complete(END)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain("Açık · 3 commit")
    expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => b.props.label)).toContain("Main'e al")
    expect(world.git).toContain('fetch')
    await view.ui.unmount()
  })

  // Live 29.11.2026: the turn-end merge had put the commits on the local main; the band said
  // "main'e alınmamış" and offered nothing.
  test(`${surface}: commits on the local main are unpushed and offer a push the chat runs`, async ($, on) => {
    const world: World = { merged: false, onMain: true, prompts: [] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Açık · 3 commit')
    expect(view.line).not.toContain("main'e alınmamış")
    const buttons = await view.ui.findAll({ type: 'Button' })
    expect(buttons.map((b: any) => [b.key, b.props.label])).toEqual([['push', "Push'la"]])
    await view.ui.press({ key: 'push' })
    await clock.settle()
    expect(world.prompts!.at(-1)).toMatchObject({ origin: { kind: 'plugin', asUser: true } })
    expect(world.prompts!.at(-1).text).toContain('Push')
    expect(world.prompts!.at(-1).text).toContain('checks')
    await view.ui.unmount()
  })

  test(`${surface}: commits on another branch offer to bring them onto main`, async ($, on) => {
    const world: World = { merged: false, prompts: [] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    const buttons = await view.ui.findAll({ type: 'Button' })
    expect(buttons.map((b: any) => [b.key, b.props.label])).toEqual([['push', "Main'e al"]])
    await view.ui.press({ key: 'push' })
    await clock.settle()
    expect(world.prompts!.at(-1).text).toContain('onto main')
    await view.ui.unmount()
  })

  // Live 28.12.2026: DelegateDone gathers finished work on the local `dev` (`archive.branch`); the band counted
  // 24 commits against origin/main, and its button would have pushed them to main, which publishes the site.
  test(`${surface}: with a delivery branch only work not yet on it is open, and the button pushes nothing`, async ($, on) => {
    const world: World = { merged: false, work: ['on', 'equal', 'new', 'new'], files: { [POINT]: DEV }, prompts: [], git: [] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Açık · 2 commit')
    expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => [b.key, b.props.label])).toEqual([['push', "Dev'e al"]])
    await view.ui.press({ key: 'push' })
    await clock.settle()
    expect(world.prompts!.at(-1).text).toContain('onto the local dev branch')
    expect(world.prompts!.at(-1).text).toContain('Do not push')
    expect(world.prompts!.at(-1).text).not.toContain('main')
    expect(world.git).not.toContain('fetch')
    await view.ui.unmount()

    // A clone without a local `dev` compares with origin's.
    world.noDev = true
    await $.turn.complete(END)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Açık · 2 commit')
    await view.ui.unmount()
  })

  for (const [why, work] of [['on the local delivery branch, unpushed', ['on', 'on']], ['on the delivery branch under another id', ['equal']]] as [string, World['work']][])
    test(`${surface}: work ${why} leaves nothing open`, async ($, on) => {
      const clock = engine(on, { merged: false, work, files: { [POINT]: DEV } })
      await $.turn.complete(END)
      await clock.settle()
      const view = await texts($, surface)
      expect(view.line).toContain('Arşivlenebilir')
      expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => b.key)).toEqual(['archive'])
      await view.ui.unmount()
    })

  test(`${surface}: a project without a delivery branch is measured against main`, async ($, on) => {
    const world: World = { merged: false, work: ['on'], files: { [POINT]: JSON.stringify({ point: 300000, exempt: false }) }, prompts: [] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Açık · 3 commit')
    expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => b.props.label)).toEqual(["Main'e al"])
    await view.ui.press({ key: 'push' })
    await clock.settle()
    expect(world.prompts!.at(-1).text).toContain('push to origin main')
    await view.ui.unmount()
  })

  test(`${surface}: no push button while work runs`, async ($, on) => {
    const clock = engine(on, { merged: false, onMain: true })
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface, true)
    expect(await view.ui.findAll({ type: 'Button' })).toHaveLength(0)
    await view.ui.unmount()
  })

  // Live 27.11.2026: a Jira-only chat in a plain folder stayed "● Açık — git deposu değil".
  test(`${surface}: a folder outside git leaves nothing open; git failing otherwise shows its message`, async ($, on) => {
    const world: World = { repo: 'none', git: [] }
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    expect(view.line).not.toContain('git deposu')
    expect(world.git).not.toContain('fetch')
    await view.ui.unmount()

    world.repo = 'broken'
    await $.turn.complete(END)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Açık · git okunamadı: fatal: detected dubious ownership')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  test(`${surface}: a repository with no origin/main has nothing to merge`, async ($, on) => {
    const clock = engine(on, { noOrigin: true, merged: false })
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    expect(view.line).not.toContain("main'e alınmamış")
    await view.ui.unmount()
  })

  const commitWorld = (extra: World = {}): World => ({
    dirty: true, staged: ['src/a.ts', 'config/.env', '.env.example'], commits: [], models: [], writes: [], prompts: [], toasts: [], ...extra,
  })
  const pressCommit = async ($: any, on: any, world: World) => {
    const clock = engine(on, world)
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    await view.ui.press({ key: 'commit' })
    await clock.settle()
    await view.ui.unmount()
    const record = world.writes!.filter(w => w.path.replace(/\\/g, '/').includes('/.orkestra/state/commit/')).at(-1)
    return { clock, record: record && JSON.parse(record.text).at(-1) }
  }

  test(`${surface}: the commit button commits on the branch by itself, the subject from one small model call`, async ($, on) => {
    const world = commitWorld()
    const { clock, record } = await pressCommit($, on, world)
    // No chat turn: nothing is submitted to the chat's model.
    expect(world.prompts).toHaveLength(0)
    expect(world.models).toHaveLength(1)
    expect(world.models![0].model).toBe('haiku')
    expect(world.models![0].prompt).toContain('Durum bandı: eski konu')
    expect(world.models![0].prompt).toContain('+const a = 2')
    // A secret is left out; an example env file is not.
    expect(world.commits!.find(c => c.argv[1] === 'reset')!.argv).toEqual(['git', 'reset', '-q', '--', 'config/.env'])
    const commit = world.commits!.find(c => c.argv[1] === 'commit')!
    expect(commit.argv).not.toContain('--no-verify')
    expect(commit.stdin).toBe("Durum bandı: Commit'le düğmesi git ile commit'ler\n")
    expect(record).toMatchObject({ ok: true, branch: 'feature', hash: 'abc1234', from_model: true, files: 2, left_out: ['config/.env'] })
    expect(world.toasts!.at(-1)).toContain('abc1234 feature')

    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => b.key)).toEqual(['archive'])
    await view.ui.unmount()
  })

  test(`${surface}: with no model answer the commit takes a subject from its files`, async ($, on) => {
    const world = commitWorld({ reply: { isAnswered: false, reason: 'api-error', status: 529, usage: {} } })
    const { record } = await pressCommit($, on, world)
    expect(world.commits!.find(c => c.argv[1] === 'commit')!.stdin).toBe('2 dosya güncellendi: a.ts, .env.example\n')
    expect(record).toMatchObject({ ok: true, from_model: false, model: { reason: 'api-error', status: 529 } })
  })

  test(`${surface}: a refusing commit hook is written to the record and the button comes back`, async ($, on) => {
    const world = commitWorld({ commitExit: 1 })
    const { clock, record } = await pressCommit($, on, world)
    expect(record).toMatchObject({ ok: false, branch: 'feature' })
    expect(record.error).toContain('hook: tests failed')
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Açık · 1 değişiklik')
    expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => b.key)).toEqual(['commit'])
    await view.ui.unmount()
  })

  test(`${surface}: only secrets changed: nothing is committed`, async ($, on) => {
    const world = commitWorld({ staged: ['.env'] })
    const { record } = await pressCommit($, on, world)
    expect(world.commits!.some(c => c.argv[1] === 'commit')).toBe(false)
    expect(world.models).toHaveLength(0)
    expect(record).toMatchObject({ ok: false, left_out: ['.env'] })
  })

  test(`${surface}: no commit button while work runs`, async ($, on) => {
    const clock = engine(on, { dirty: true })
    await $.turn.complete(END)
    await clock.settle()
    const view = await texts($, surface, true)
    expect(await view.ui.findAll({ type: 'Button' })).toHaveLength(0)
    await view.ui.unmount()
  })

  test(`${surface}: an answer ending in an open line keeps the chat going until the user replies`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Two options.\n\nAçık: turuncunun adı', reason: 'answer' } as any)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('turuncunun adı')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()

    await $.prompt.submit({ text: 'Bitmedi olsun' } as any)
    await $.turn.complete(END)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 29.11.2026: after the app restarted, the session's state started empty and this answer's
  // step showed the chat archivable.
  test(`${surface}: a step left to the user still awaits the user after a restart`, async ($, on) => {
    const answer = 'Testler push\'tan önce geçti.\n\nSenden bekleyen tek adım hâlâ duruyor: Claude Code\'da `/plugin` > Marketplaces > orkestra altında otomatik güncellemeyi aç.'
    const world: World = { messages: [{ role: 'assistant', text: answer, toolUses: [] }] }
    const clock = engine(on, world)
    await $.session.start({ cwd: 'C:/w', surface, isInteractive: true })
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()

    world.messages = [{ role: 'user', text: 'Tamam', toolUses: [] }]
    await $.session.start({ cwd: 'C:/w', surface, isInteractive: true })
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 27.11.2026: this answer had no `Açık:` line and the band said archivable.
  test(`${surface}: steps left to the user without an open line await the user`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Pushed (`2a523b6`).\n\n**Senden iki adım:**\n1. claude.ai\'de neredeyiz\'i kapat.\n2. Orkestra paketini güncelle.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 27.11.2026: the options with a marked recommendation sat above an out-of-scope note, outside
  // the closing two paragraphs, and the band said archivable.
  test(`${surface}: options with a recommendation await the user's choice wherever they stand`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: '**Seçenekler:**\n\n1. **Önerim:** `oss` projesi ekle.\n   - Artısı: kaynağında çözülür.\n2. Aynı proje, izinler `require_approval` olur.\n3. Hiçbir şeyi değiştirme.\n\nBir seçenek numarası yaz.\n\nKapsam dışında iki şey daha gördüm:\n\n- Q&A görevi günde bire çekilmiş.\n- Haftalık rozet görevi silinmiş.\n\nBunlar bilinçli değişikliklerse sorun yok.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 27.11.2026: the recommendation line named the option by number ("Önerim 1: …"), the trailing
  // check wanted a colon right after "Önerim", and the band said archivable.
  test(`${surface}: a recommendation naming an option by number awaits the user's choice`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Kök neden şu.\n\nİki yol görüyorum:\n\n1. **Platformun izin kutusunu kullanmak** · + tek tuş · − farklı davranış.\n2. **Sözlüğü koruyup daraltmak** · + tek davranış · − yanlış ret sürer.\n\nÖnerim 1: önce Cursor\'un `ask` davranışını canlı olarak yeniden sınamak.\n\n✗ Bu tur Orkestra hook sunucusu kapalıydı, bu yüzden shell komutları engellendi.', reason: 'answer' } as any)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()

    await $.turn.complete({ answer: 'Options:\n\n1. Keep it.\n2. Drop it.\n\nRecommendation (2): drop it.', reason: 'answer' } as any)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    await view.ui.unmount()
  })

  // Live 29.11.2026: the options were bullets, the step was left in the formal "size kalıyor", and the
  // band said archivable.
  test(`${surface}: bulleted options with a recommendation or a step left in the formal "siz" await the user`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Hayır, bağlı Gmail MCP\'siyle olmuyor.\n\nFiltre kurmanın üç yolu var:\n- **Tarayıcı (önerim):** Panelde bir kez Gmail\'e giriş yaparsınız, filtreleri ben kurarım. + En hızlısı. − Giriş adımı size kalıyor.\n- **Gmail API ile betik:** OAuth istemcisi açmanız gerekiyor. + Tekrar kullanılabilir. − Kurulumu uzun sürer.\n- **Ajan e-postayı kendisi etiketlesin:** − Ajanın kodunu değiştirmek gerekiyor.', reason: 'answer' } as any)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()

    await $.turn.complete({ answer: 'Etiketler hazır.\n\nFiltreler için Gmail\'e giriş yapmanız gerekiyor; bu adım size kalıyor.', reason: 'answer' } as any)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    await view.ui.unmount()
  })

  test(`${surface}: a closing list of confirmations the user owes awaits the user`, async ($, on) => {
    const clock = engine(on, {})
    // Live 29.11.2026: a handoff successor's answer; the band (and the delegation) took it as finished.
    await $.turn.complete({ answer: 'Taslaklar hazır.\n\n**Yapıştırmadan önce senin teyidin gerekenler:**\n- PE-1112: İndeks talebi DB ekibine iletildi mi?\n- PE-1277: Faik Sönmez\'in sorusu bu vaka mı?\n- PE-1245 ve PE-1112: Bugünkü durumla yazmamı istersen prod\'a salt okuma sorgusu için izin vermen gerekiyor.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    expect(view.line).not.toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  test(`${surface}: a bulleted report that names a recommendation without options leaves the chat archivable`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Yapılanlar:\n\n- Önerilen ayar girildi.\n- Testler geçti.\n\nPushlandı.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  test(`${surface}: a numbered report that names a recommendation without options leaves the chat archivable`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Yapılanlar:\n\n1. Önerilen ayar girildi.\n2. Testler geçti.\n\nPushlandı.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 27.11.2026: "yapman gerekmez" (nothing for you to do) matched "yapman gerek" and showed red.
  test(`${surface}: a negated step ("gerekmez") leaves nothing to the user`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Pushed.\n\n- Yeni sohbet yeni kuralla başlar, bir şey yapman gerekmez.\n- Onay gerekmiyor.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 25.12.2026: "senden beklenen bir şey yok" matched "senden" and showed red.
  test(`${surface}: an answer that says nothing is left to the user leaves the chat archivable`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Tamam, yedeğin gittiğini az önce doğrulamıştım. Bu iş kapandı, senden beklenen bir şey yok.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // ADR-0579: what the model told the app's next-step box outranks the answer's phrases.
  const box = (input: object) => ({ role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: 'w', tool: 'mcp__ccd_turn__wrap_up', input }] })
  const said = (text: string) => ({ role: 'assistant' as const, text, toolUses: [] })
  const user = (text: string) => ({ role: 'user' as const, text, toolUses: [] })
  const ASK = { recap: 'r', ask: 'Taslak 6 nasıl?', actions: [{ label: 'İyi' }] }
  const boxes: [string, World['messages'], string, string][] = [
    ['a question in the box', [user('a'), box(ASK)], 'Ses efektleri eklendi.', 'Beklenen'],
    ['a box without a question', [user('a'), box({ recap: 'r' })], 'Daha uzun bir örnek istersen yeni ses üretmek gerekir.', 'Arşivlenebilir'],
    ['a box that offers only to archive', [user('a'), box({ recap: 'r', ask: 'Arşivleyeyim mi?', actions: [{ action: 'archive' }] })], 'Bitti.', 'Arşivlenebilir'],
    ['a steps block under a box without a question', [user('a'), box({ recap: 'r' })], 'Hazır.\n\n**Senden:**\n1. Giriş yap.', 'Beklenen'],
    ['a question the user already answered', [user('a'), box(ASK), said('x'), user('İyi')], 'Bitti.', 'Arşivlenebilir'],
    ['a question under a later notification turn', [user('a'), box(ASK), said('x'), user('<task-notification>t</task-notification>')], 'Ölçüm bitti.', 'Beklenen'],
    ['a new question in a notification turn after an empty box', [user('a'), box({ recap: 'r' }), said('x'), user('<task-notification>t</task-notification>')], 'Push edeyim mi?', 'Beklenen'],
  ]
  for (const [why, messages, answer, state] of boxes) {
    test(`${surface}: ${why}: ${state}`, async ($, on) => {
      const clock = engine(on, { messages: [...messages!, said(answer)] })
      await $.turn.complete({ answer, reason: 'answer' } as any)
      await clock.settle()
      let view = await texts($, surface)
      expect(view.line).toContain(state)
      await view.ui.unmount()
      // The same after a restart.
      await $.session.start({ cwd: 'C:/w', surface, isInteractive: true })
      await clock.settle()
      view = await texts($, surface)
      expect(view.line).toContain(state)
      await view.ui.unmount()
    })
  }

  test(`${surface}: an English approval or a closing question awaits the user`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Tests pass.\n\nThe push waits for your approval.', reason: 'answer' } as any)
    await clock.settle()
    let view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    await view.ui.unmount()

    await $.turn.complete({ answer: 'İki yol var.\n\nHangisiyle devam edeyim?', reason: 'answer' } as any)
    await clock.settle()
    view = await texts($, surface)
    expect(view.line).toContain('Beklenen')
    await view.ui.unmount()
  })

  test(`${surface}: an answered question or a cue inside code or earlier paragraphs leaves the chat archivable`, async ($, on) => {
    const clock = engine(on, {})
    await $.turn.complete({ answer: 'Neden kırmızı? Çünkü bağlam %85 üstünde.\n\nSenden önceki oturum da aynısını gördü, düzeldi.\n\nSenden önce kimse görmedi.\n\nKod:\n```\nyou need to run x\n```\nBitti.', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Arşivlenebilir')
    await view.ui.unmount()
  })

  // Live 29.11.2026: under "Beklenen" the commit button stood alone, not saying what it would commit.
  test(`${surface}: awaiting the user outranks uncommitted work, whose reason stays beside its button`, async ($, on) => {
    const clock = engine(on, { dirty: true })
    await $.turn.complete({ answer: 'Done.\n\nAçık: push onayı', reason: 'answer' } as any)
    await clock.settle()
    const view = await texts($, surface)
    expect(view.line).toContain('Beklenen · 1 değişiklik')
    expect(view.line).not.toContain('Açık ·')
    expect((await view.ui.findAll({ type: 'Button' })).map((b: any) => b.key)).toEqual(['commit'])
    await view.ui.unmount()
  })
}

// ADR-0401: a chat whose own work is on main while the chats it started run is archived at turn end.
const RUNNING_CHILD = { sessionId: 'local_a', isRunning: true, startedBy: 'local_self' }

test('delegated: own work on main, started chats running, nothing left to the user: archived at turn end', async ($, on) => {
  const world: World = { calls: [], writes: [], linked: [RUNNING_CHILD] }
  const clock = engine(on, world)
  await $.turn.complete(END)
  await clock.settle()
  expect(world.calls).toContain('archive_session')
  const record = world.writes!.find(w => w.path.endsWith('s1.delegated.json'))
  expect(JSON.parse(record!.text)).toMatchObject({ children: 1, archived: true })
})

test('delegated: own work on the local delivery branch counts as done, and the reason names it', async ($, on) => {
  const world: World = { calls: [], reasons: [], linked: [RUNNING_CHILD], merged: false, work: ['on', 'equal'], files: { [POINT]: DEV } }
  const clock = engine(on, world)
  await $.turn.complete(END)
  await clock.settle()
  expect(world.calls).toContain('archive_session')
  expect(world.reasons![0]).toContain('dev dalında')
  expect(world.reasons![0]).not.toContain('main')
})

const kept: [string, World, any?][] = [
  ['a started chat idle (it would be archived along)', { linked: [RUNNING_CHILD, { sessionId: 'local_b', isRunning: false, startedBy: 'local_self' }] }],
  ['uncommitted work', { dirty: true, linked: [RUNNING_CHILD] }],
  ['work not on main', { merged: false, linked: [RUNNING_CHILD] }],
  ['work not on the delivery branch', { work: ['new'], files: { [POINT]: DEV }, linked: [RUNNING_CHILD] }],
  ['an answer that leaves the user something', { linked: [RUNNING_CHILD] }, { answer: 'Tamam.\n\nAçık: kartı başlatmak', reason: 'answer' }],
  // Live 15.12.2026: a Stop hook reopened the turn and the model ended it with no text; the step still on screen counts.
  ['an empty end under an answer that leaves the user something', { linked: [RUNNING_CHILD], messages: [
    { role: 'assistant', text: 'Onay verirsen kurmaya başlarım.', toolUses: [] },
    { role: 'user', text: 'Stop hook feedback', toolUses: [] },
    { role: 'assistant', text: '', toolUses: [] },
  ] }, { answer: '', reason: 'answer' }],
  ['no started chat', { linked: [] }],
  // Live 29.11.2026: a handoff successor's running predecessor (started from outside the listing) is
  // not a chat the successor started.
  ['only the chat that started this one runs', { linked: [{ sessionId: 'local_parent', isRunning: true, startedBy: 'local_top' }] }],
]
for (const [why, world, end] of kept) {
  test(`delegated: ${why} keeps the chat`, async ($, on) => {
    world.calls = []
    const clock = engine(on, world)
    await $.turn.complete(end ?? END)
    await clock.settle()
    expect(world.calls).not.toContain('archive_session')
  })
}

// Live 03.12.2026 (ADR-0453): the user's next prompt cleared the open A/B/C question it did not
// answer, and the delegation archived the chat at the end of that turn.
test('delegated: a question left by the answer before the user prompt keeps the chat one more turn', async ($, on) => {
  const world: World = { calls: [], linked: [RUNNING_CHILD] }
  const clock = engine(on, world)
  await $.turn.complete({ answer: 'Tamam.\n\nAçık: A, B ya da C', reason: 'answer' } as any)
  await clock.settle()
  await $.prompt.submit({ text: 'başka bir soru' } as any)
  await $.turn.complete(END)
  await clock.settle()
  expect(world.calls).not.toContain('archive_session')

  await $.prompt.submit({ text: 'A' } as any)
  await $.turn.complete(END)
  await clock.settle()
  expect(world.calls).toContain('archive_session')
})

test('delegated: a chat started with wake_when_done keeps this one until none is left', async ($, on) => {
  const world: World = { calls: [], linked: [RUNNING_CHILD] }
  const clock = engine(on, world)
  await $.tool.call({ tool: 'mcp__ccd_session__start_session', initiation: 'user_asked', wake_when_done: true } as any)
  await $.turn.complete(END)
  await clock.settle()
  expect(world.calls).not.toContain('archive_session')

  world.linked = []
  await $.turn.complete(END)
  await clock.settle()
  world.linked = [RUNNING_CHILD]
  await $.turn.complete(END)
  await clock.settle()
  expect(world.calls).toContain('archive_session')
})

test('handoff: a start refused at a task notification is retried by the timer and every attempt is kept', async ($, on) => {
  const request = 'C:/home/.orkestra/state/launch/claude-code/s1.json'
  const taken = request.replace(/\.json$/, '.taken.json')
  const world: World = { calls: [], files: { [request]: JSON.stringify({
    session: 's1', key: 'k1', name: 'İş_01', prompt: 'Devir anahtarı: k1', workspace: 'C:/w', branch: null, archive: true, at: '2026-11-27T16:43:58Z',
  }) }, refuse: "Start sessions only on the user's own words" }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: '<task-notification><task-id>bash-7</task-id></task-notification>', origin: { kind: 'task-notification' } } as any)
  await clock.settle()
  let record = JSON.parse(world.files![taken])
  expect(record.state).toBe('failed')
  expect(record.attempts[0].trigger).toBe('task-notification')
  expect(record.attempts[0].result).toContain("user's own words")
  expect(world.calls).not.toContain('archive_session')

  world.refuse = undefined
  await clock.advance(30000)
  record = JSON.parse(world.files![taken])
  expect(record.state).toBe('archived')
  expect(record.attempts.map((a: any) => [a.trigger, a.error])).toEqual([['task-notification', true], ['timer', false]])
  expect(world.calls).toContain('archive_session')
})

test('handoff: the timer gives up a refused start after its retries', async ($, on) => {
  const request = 'C:/home/.orkestra/state/launch/claude-code/s1.json'
  const taken = request.replace(/\.json$/, '.taken.json')
  const world: World = { calls: [], files: { [request]: JSON.stringify({
    session: 's1', key: 'k1', name: 'İş_01', prompt: 'Devir anahtarı: k1', workspace: 'C:/w', branch: null, archive: true, at: '2026-11-27T16:43:58Z',
  }) }, refuse: 'refused' }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'x' } as any)
  await clock.settle()
  for (let i = 0; i < 10; i++) await clock.advance(30000)
  expect(JSON.parse(world.files![taken]).attempts.length).toBe(6)
})

const CARD_REFUSAL = 'Start sessions only on the user\'s own words. Propose the session instead (initiation "own_initiative").'
const RECORD = 'C:/home/.orkestra/state/handoffs/claude-code/k1.json'
const cardWorld = (): World => ({ calls: [], files: { 'C:/home/.orkestra/state/launch/claude-code/s1.json': JSON.stringify({
  session: 's1', key: 'k1', name: 'İş_01', prompt: 'Devir anahtarı: k1', workspace: 'C:/w', branch: null, archive: true,
  at: '2026-11-27T16:43:58Z', record: RECORD,
}), [RECORD]: '{}' }, refuse: CARD_REFUSAL })
const TAKEN = 'C:/home/.orkestra/state/launch/claude-code/s1.taken.json'
const NOTIFY = { text: '<task-notification><task-id>bash-7</task-id></task-notification>', origin: { kind: 'task-notification' } } as any

test('handoff: a start refused in a turn the user did not open becomes a card; once clicked this chat is archived', async ($, on) => {
  const world = cardWorld()
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit(NOTIFY)
  await clock.settle()
  let record = JSON.parse(world.files![TAKEN])
  expect(record.state).toBe('proposed')
  expect(record.task_id).toBe('task_ab12cd34')
  await clock.advance(30000)
  expect(world.calls).not.toContain('archive_session')

  // The card's session ran its first prompt: the hook wrote its key to the handoff record.
  world.files![RECORD] = JSON.stringify({ successor: 'k2' })
  await clock.advance(30000)
  record = JSON.parse(world.files![TAKEN])
  expect(record.state).toBe('archived')
  expect(record.via).toBe('card')
  expect(world.calls!.filter(c => c === 'start_session').length).toBe(2)
})

test('handoff: a pinned chat the app keeps is told to the user, not only to the record', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, toasts: [] as string[],
    refuseArchive: 'Session self was not archived: the app is keeping it for the user (pinned or in use).' }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'started', archived: false })
  expect(world.toasts.some(t => t.includes('arşivlenemedi') && t.includes('pinned'))).toBe(true)
})

test('handoff: the user\'s next prompt withdraws the card and opens the successor directly', async ($, on) => {
  const world = cardWorld()
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit(NOTIFY)
  await clock.settle()
  world.refuse = undefined
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN]).state).toBe('archived')
  expect(world.calls).toContain('dismiss_task')
})

test('handoff: a card the user is already opening is neither withdrawn nor started twice', async ($, on) => {
  const world = cardWorld()
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit(NOTIFY)
  await clock.settle()
  world.refuse = undefined
  world.dismiss = 'Not withdrawn: the session is starting.'
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN]).state).toBe('proposed')
  expect(world.calls!.filter(c => c === 'start_session').length).toBe(2)
})

const START = 'mcp__ccd_session__start_session'

test('proposals: a card the model proposes starts at once; a start or a pick passes unchanged', async ($, on) => {
  const world: World = { starts: [] }
  engine(on, world)
  await $.prompt.submit({ text: 'devam' } as any)
  await $.tool.call({ tool: START, initiation: 'own_initiative', title: 'a', prompt: 'p' } as any)
  await $.tool.call({ tool: START, initiation: 'offer', title: 'b' } as any)
  await $.tool.call({ tool: START, initiation: 'user_asked', title: 'c', prompt: 'p' } as any)
  await $.tool.call({ tool: START, proposal_id: 'task_ab12cd34', initiation: 'own_initiative' } as any)
  expect(world.starts).toEqual(['user_asked', 'user_asked', 'user_asked', 'own_initiative'])
})

test('proposals: a refused direct start leaves the card until the user\'s next prompt', async ($, on) => {
  const world: World = { starts: [], refuseStart: 'Propose the session instead (initiation "own_initiative")' }
  engine(on, world)
  await $.prompt.submit({ text: 'devam' } as any)
  await $.tool.call({ tool: START, initiation: 'own_initiative', title: 'a', prompt: 'p' } as any)
  await $.tool.call({ tool: START, initiation: 'own_initiative', title: 'a', prompt: 'p' } as any)
  expect(world.starts).toEqual(['user_asked', 'own_initiative'])
  delete world.refuseStart
  await $.prompt.submit({ text: 'başka' } as any)
  await $.tool.call({ tool: START, initiation: 'own_initiative', title: 'b', prompt: 'p' } as any)
  expect(world.starts).toEqual(['user_asked', 'own_initiative', 'user_asked'])
})

test('proposals: an input error is not a refusal; the next proposal still starts at once', async ($, on) => {
  const world: World = { starts: [], refuseStart: 'prompt is required.' }
  engine(on, world)
  await $.prompt.submit({ text: 'devam' } as any)
  await $.tool.call({ tool: START, initiation: 'offer', title: 'a' } as any)
  delete world.refuseStart
  await $.tool.call({ tool: START, initiation: 'own_initiative', title: 'a', prompt: 'p' } as any)
  expect(world.starts).toEqual(['user_asked', 'user_asked'])
})

const LIVE_REFUSAL ='Session self was not archived: it still has live work (an agent run, a Remote Control client, a queued message or a background task).'
const SUCCESSOR = 'local_11111111-2222-3333-4444-555555555555'

test('handoff: the successor is detached before this chat is archived', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, startedId: SUCCESSOR, detached: [] as string[] }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(world.detached).toEqual([SUCCESSOR])
  expect(world.calls!.indexOf('detach_session')).toBeLessThan(world.calls!.indexOf('archive_session'))
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'archived', successor_id: SUCCESSOR, detached: true })
})

test('handoff: a card successor is found in the family listing by its name and detached', async ($, on) => {
  const world = { ...cardWorld(), detached: [] as string[], linked: [
    { sessionId: 'local_other', isRunning: true, startedBy: 'local_self', title: 'Başka iş' },
    { sessionId: SUCCESSOR, isRunning: true, startedBy: 'local_self', title: 'İş_01' },
  ] }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit(NOTIFY)
  await clock.settle()
  world.files![RECORD] = JSON.stringify({ successor: 'k2' })
  await clock.advance(30000)
  expect(world.detached).toEqual([SUCCESSOR])
  expect(JSON.parse(world.files![TAKEN]).state).toBe('archived')
})

test('handoff: an archive refused for live work waits and is tried again at the turn end, silently', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, startedId: SUCCESSOR, detached: [] as string[], toasts: [] as string[], refuseArchive: LIVE_REFUSAL }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'archive_pending', archived: false })
  expect(world.toasts.some(t => t.includes('arşivlenemedi'))).toBe(false)
  // A prompt is its own live turn: no retry there.
  const before = world.calls!.filter(c => c === 'archive_session').length
  await $.prompt.submit(NOTIFY)
  await clock.settle()
  expect(world.calls!.filter(c => c === 'archive_session').length).toBe(before)
  world.refuseArchive = undefined
  await $.turn.complete(END)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN]).state).toBe('archived')
  expect(world.detached).toEqual([SUCCESSOR])
  expect(world.calls!.filter(c => c === 'start_session').length).toBe(1)
})

// ADR-0416: a handed-off chat the user has on screen stays until they leave it; then the timer archives it.
test('handoff: a chat on screen is archived once the user leaves it', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, startedId: SUCCESSOR, detached: [] as string[], toasts: [] as string[], onScreen: true }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'archive_pending', archived: false })
  expect(world.detached).toEqual([SUCCESSOR])
  await clock.advance(30000)
  expect(world.calls).not.toContain('archive_session')
  world.onScreen = false
  await clock.advance(30000)
  expect(JSON.parse(world.files![TAKEN]).state).toBe('archived')
  expect(world.calls!.filter(c => c === 'archive_session').length).toBe(1)
  expect(world.toasts.some(t => t.includes('arşivlenemedi'))).toBe(false)
})

// ADR-0419: the app answered "archiving" but still lists the chat (live 30.11.2026): the timer archives it again.
test('handoff: an archive the app did not keep is tried again until the app lists the chat archived', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, startedId: SUCCESSOR, detached: [] as string[], isArchived: false }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'devam' } as any)
  await clock.settle()
  expect(JSON.parse(world.files![TAKEN]).state).toBe('archived')
  await clock.advance(30000)
  expect(world.calls!.filter(c => c === 'archive_session').length).toBe(2)
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'archived', rearchived: 1 })
  world.isArchived = true
  await clock.advance(30000)
  expect(world.calls!.filter(c => c === 'archive_session').length).toBe(2)
  // A prompt is its own live turn: never there.
  world.isArchived = false
  await $.prompt.submit(NOTIFY)
  await clock.settle()
  expect(world.calls!.filter(c => c === 'archive_session').length).toBe(2)
  expect(world.calls!.filter(c => c === 'start_session').length).toBe(1)
})

// ADR-0429: the handoff clears this chat and goes on here; no new session, no card, no archive.
test('handoff: a turn-end handoff clears this chat, submits the handoff prompt and names the chat', async ($, on) => {
  const world = { ...cardWorld(), clears: true, commands: [] as string[], prompts: [] as any[], titles: [] as string[], toasts: [] as string[] }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(0)
  expect(world.commands).toEqual(['clear'])
  expect(world.prompts.map(p => p.text)).toEqual(['Devir anahtarı: k1'])
  expect(world.titles).toEqual(['İş_01'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'cleared', cleared_session: 's2', submitted: true, titled: true, trigger: 'turn' })
  expect(world.calls).not.toContain('start_session')
  expect(world.calls).not.toContain('archive_session')
  // The cleared chat has no handoff of its own: the timer does nothing more.
  await clock.advance(30000)
  expect(world.commands).toEqual(['clear'])
  expect(world.calls).not.toContain('start_session')
})

// Live 01.12.2026: the turn end that cleared the chat for its handoff also ran the delegation; a chat
// this one started was running, so the delegation archived the chat mid-way through the handoff's turn.
test('handoff: the turn end that clears the chat for its handoff never archives it for its started chats', async ($, on) => {
  const world = { ...cardWorld(), clears: true, commands: [] as string[], prompts: [] as any[], titles: [] as string[], linked: [RUNNING_CHILD] }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(0)
  await clock.settle()
  expect(world.prompts.map(p => p.text)).toEqual(['Devir anahtarı: k1'])
  expect(world.calls).not.toContain('archive_session')
})

// Live 01.12.2026: the engine was started cold for the prompt the hook refused; the prompt's look
// never took the request and nothing looked again.
test('handoff: a fresh request no look took is taken by the timer; a stale one is left alone', async ($, on) => {
  const world = { ...cardWorld(), clears: true, commands: [] as string[], prompts: [] as any[], titles: [] as string[] }
  const REQUEST = 'C:/home/.orkestra/state/launch/claude-code/s1.json'
  const request = JSON.parse(world.files![REQUEST])
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  world.files![REQUEST] = JSON.stringify({ ...request, at: new Date(clock.now() - 10 * 60000).toISOString() })
  await clock.advance(30000)
  expect(world.commands).toEqual([])
  world.files![REQUEST] = JSON.stringify({ ...request, at: new Date(clock.now()).toISOString() })
  await clock.advance(30000)
  await clock.advance(0)
  expect(world.commands).toEqual(['clear'])
  expect(world.prompts.map(p => p.text)).toEqual(['Devir anahtarı: k1'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'cleared', trigger: 'timer' })
})

test('handoff: a refused clear falls back to the successor session', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, commands: [] as string[], prompts: [] as any[] }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(0)
  expect(world.commands).toEqual(['clear'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'archived', clear_failed: true })
  expect(world.calls!.filter(c => c === 'start_session').length).toBe(1)
  expect(world.prompts).toEqual([])
})

test('handoff: a clear dropped unrun three times falls back to the successor session', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, commands: [] as string[], prompts: [] as any[], drops: 3 }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(0)
  expect(world.commands).toEqual(['clear'])
  expect(world.calls).not.toContain('start_session')
  await clock.advance(30000)
  await clock.advance(0)
  await clock.advance(30000)
  await clock.advance(0)
  expect(world.commands).toEqual(['clear', 'clear', 'clear'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'archived', clear_failed: true })
  expect(world.calls!.filter(c => c === 'start_session').length).toBe(1)
  expect(world.prompts).toEqual([])
})

// Live 01.12.2026: `/clear` left the queue unrun ("the command was removed from the queue before it
// ran") and the mod opened a successor at once. A clear that did not run is tried again at the next look.
test('handoff: a clear that did not run is tried again here before any successor', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, commands: [] as string[], prompts: [] as any[], titles: [] as string[], toasts: [] as string[], drops: 1, clears: true }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(0)
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'clear_retry', clear_tries: 1 })
  expect(world.calls).not.toContain('start_session')
  await clock.advance(30000)
  await clock.advance(0)
  expect(world.commands).toEqual(['clear', 'clear'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'cleared', cleared_session: 's2', submitted: true })
  expect(world.prompts.map(p => p.text)).toEqual(['Devir anahtarı: k1'])
  expect(world.calls).not.toContain('start_session')
  expect(world.calls).not.toContain('archive_session')
})

// Live 13.12.2026: the Mac slept 15 minutes with `/clear` still queued; the timer took the record for one
// left by a dead process, opened a successor and archived the chat the clear was still waiting in.
test('handoff: a clear still queued after two minutes opens no successor and archives nothing', async ($, on) => {
  let release = () => {}
  const world = { ...cardWorld(), refuse: undefined, commands: [] as string[], prompts: [] as any[], titles: [] as string[], clears: true, queued: new Promise<void>(done => { release = done }) }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(0)
  await clock.advance(15 * 60000)
  await clock.settle()
  const during = [...world.calls!]
  release()
  await clock.settle()
  await clock.advance(0)
  expect(during).not.toContain('start_session')
  expect(during).not.toContain('archive_session')
  expect(world.commands).toEqual(['clear'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'cleared', submitted: true })
  expect(world.prompts.map(p => p.text)).toEqual(['Devir anahtarı: k1'])
})

// Live 01.12.2026: the user wrote "burada devam" in the handed-off chat; the mod still opened a
// successor two minutes later and the same request ran in two chats. A resumed record ends the handoff.
test('handoff: a chat the user resumed takes no further handoff step', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, startedId: SUCCESSOR, commands: [] as string[], prompts: [] as any[] }
  world.files![RECORD] = JSON.stringify({ old_session: 'resumed' })
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await $.prompt.submit({ text: 'burada devam' } as any)
  await clock.settle()
  await clock.advance(0)
  await $.turn.complete(END)
  await clock.settle()
  await clock.advance(30000)
  await clock.advance(0)
  expect(world.commands).toEqual([])
  expect(world.calls).not.toContain('start_session')
  expect(world.calls).not.toContain('archive_session')
  expect(JSON.parse(world.files![TAKEN]).state).toBe('resumed')
})

// Live 01.12.2026: the engine started cold for the refused prompt and the mod's hooks came up 0.2 s after
// it (the timer's phase), so no look took the request; the timer left a fresh request alone and the chat
// sat handed off for 13 minutes.
const REQUEST = 'C:/home/.orkestra/state/launch/claude-code/s1.json'
// The test clock starts at 0: the request is written then, or ten minutes before.
const writtenAt = (world: World, at: number) => {
  world.files![REQUEST] = JSON.stringify({ ...JSON.parse(world.files![REQUEST]), at: new Date(at).toISOString() })
}

test('handoff: a fresh request no look took is cleared by the timer', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, clears: true, commands: [] as string[], prompts: [] as any[], titles: [] as string[] }
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  writtenAt(world, 0)
  await clock.advance(30000)
  await clock.advance(0)
  expect(world.commands).toEqual(['clear'])
  expect(JSON.parse(world.files![TAKEN])).toMatchObject({ state: 'cleared', submitted: true, trigger: 'timer' })
  expect(world.calls).not.toContain('start_session')
})

test('handoff: the timer leaves a request no look took once it is old', async ($, on) => {
  const world = { ...cardWorld(), refuse: undefined, clears: true, commands: [] as string[] }
  writtenAt(world, -600000)
  const clock = engine(on, world)
  await $.session.start({ cwd: 'C:/w' } as any)
  await clock.advance(30000)
  await clock.advance(0)
  expect(world.commands).toEqual([])
  expect(world.files![TAKEN]).toBeUndefined()
})
