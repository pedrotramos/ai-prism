// The pure part of the composer's `@` mention (client/src/components/composer/AgentMention.tsx): where the mention is, which agents match, and
// what the text becomes when one is picked. The chip is state next to the text, never characters in it: the model never sees "@name" as text, the
// server is told which agents were mentioned (`mentionedAgents`).

export interface MentionAt {
  start: number
  query: string
}
export interface MentionAgent {
  key: string
  name: string
  description?: string
}

const MAX_QUERY = 40
export const MAX_SUGGESTIONS = 8

/** The `@query` the caret is in: an `@` at the start or after whitespace, up to the caret, with no whitespace in between; null otherwise. */
export function mentionQuery(text: string, caret: number): MentionAt | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)))
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/.test(before[at - 1]!)) return null // inside a word or an e-mail address
  const query = before.slice(at + 1)
  if (/\s/.test(query) || query.length > MAX_QUERY) return null
  return { start: at, query }
}

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

/** Name matches first, then description matches; accent and case insensitive; at most MAX_SUGGESTIONS. */
export function filterAgents<T extends MentionAgent>(agents: readonly T[], query: string): T[] {
  const q = fold(query.trim())
  if (!q) return agents.slice(0, MAX_SUGGESTIONS)
  const byName = agents.filter((a) => fold(a.name).includes(q))
  const byDesc = agents.filter((a) => !byName.includes(a) && fold(a.description ?? '').includes(q))
  return [...byName, ...byDesc].slice(0, MAX_SUGGESTIONS)
}

/** The text without the `@query` that was picked, and where the caret goes (where the mention started). */
export function applyMention(text: string, at: MentionAt): { text: string; caret: number } {
  const end = at.start + 1 + at.query.length
  const head = text.slice(0, at.start)
  const tail = text.slice(end).replace(/^ /, head.endsWith(' ') || head === '' ? '' : ' ')
  return { text: head + tail, caret: at.start }
}
