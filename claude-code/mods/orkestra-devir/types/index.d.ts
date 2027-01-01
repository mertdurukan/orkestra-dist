// The status band above the prompt: what this chat still has in flight and whether it can be archived.
export type Band = {
  context: number | null
  // Tokens in the context now, as the app counts them.
  tokens?: number | null
  // Where orkestra hands this chat off (ADR-0478): its ceiling, or the successor exemption's limit (`exempt`).
  point?: { point: number; exempt: boolean } | null
  // The project's delivery branch (`archive.branch`, ADR-0597); null: work goes to `main`.
  branch?: string | null
  // The subscription's seven-day window used, in percent; null off a subscription.
  weekly?: number | null
  // When that window resets (ISO 8601); null when the app does not say.
  weeklyResets?: string | null
  // The subscription's five-hour window used, in percent; null off a subscription.
  fiveHour?: number | null
  // External subagents (ADR-0474): the switched-on providers.
  outside?: readonly Outside[]
  // The band's provider button opened the limits rows above it.
  limitsOpen?: boolean
  // Tokens this chat has spent: its own loop, its Claude subagents and its external delegate runs.
  spent?: Spent
  // The band's token button opened the per-agent rows above it.
  tokensOpen?: boolean
  agents: number
  shells: readonly string[]
  children: number
  // Chats this one started that are idle and not archived: archiving this chat would archive them too.
  idleChildren?: number
  // A chat was started here with `wake_when_done`: this chat waits on its result.
  waits?: boolean
  // Why the chat cannot be archived yet, or null when it can; undefined before the first check.
  blocker: string | null | undefined
  handedOff: boolean
  // What the last answer leaves to the user (its `Açık: …` last line, or steps, an approval or a
  // question in its closing paragraphs); null when it leaves nothing.
  open: string | null
  // `open` as it stood when the user's last prompt came; a question that prompt may not have answered
  // keeps the chat from being archived for its started chats (ADR-0453).
  prior?: string | null
  // A question tool is waiting on the user's answer.
  asking: boolean
  // The band's "Commit'le" press is running (git and one model call).
  committing?: boolean
  // What git leaves open, which picks the band's button: changes to commit, commits on the local `main`
  // to push, or commits on another branch to bring onto `main` or the delivery branch; null when git leaves nothing.
  git?: 'dirty' | 'unpushed' | 'unmerged' | null
}

// One external provider: its quota windows in percent used (null: unknown), their reset times, the
// time its quota pause ends (null: active) and when the figures were read (ms).
export type Outside = {
  name: string; paused: string | null; five: number | null; week: number | null
  weekResets: string | null; at: number | null
}

// One agent's spend: who ran it (`Claude`, `GPT`, `Gemini`, `Cursor`), what for, on which model.
export type SpentRow = { name: string; label: string; model: string; tokens: number }
export type Spent = { main: number; model: string | null; agents: readonly SpentRow[]; outside: readonly SpentRow[] }

// What still holds the chat open and, when git holds it, which kind.
export type Left = { why: string; git?: 'dirty' | 'unpushed' | 'unmerged' } | null

declare module 'claude-code' {
  interface PluginState {
    'orkestra-devir': { band: Band }
  }
}
