// Pure logic of the turn rail (the thin strip of dashes beside the thread, one per user turn).
// No React, no DOM: the component feeds it messages and measured tops.

export const TURN_RAIL_MIN_TURNS = 3

const ATTACHMENTS_MARKER = '\n\n--- ANEXOS ---'

export interface RailMessage {
  id?: string | number | null
  role: string
  content?: string | null
  created_at?: string | null
}

export interface RailTurn {
  /** the same key ChatView gives the message row: the row carries it as data-turn */
  key: string
  prompt: string
  /** the raw text of the answer that follows (empty while none exists) */
  answer: string
  createdAt: string | null
}

/** One turn per user message, paired with the next assistant message before the following user message. */
export function buildTurns(messages: readonly RailMessage[]): RailTurn[] {
  const turns: RailTurn[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role !== 'user') continue
    let answer = ''
    for (let j = i + 1; j < messages.length && messages[j]!.role !== 'user'; j++) {
      if (messages[j]!.role === 'assistant' && messages[j]!.content) {
        answer = messages[j]!.content!
        break
      }
    }
    turns.push({ key: String(m.id ?? `local-${i}`), prompt: m.content ?? '', answer, createdAt: m.created_at ?? null })
  }
  return turns
}

/**
 * The answer as one plain line for the hover card: fenced blocks (charts, tables, code), tool/block tags and
 * markdown syntax removed. The raw text is cut first, so a huge answer costs the same as a short one.
 */
export function answerSnippet(raw: string | null | undefined, max: number): string {
  if (!raw) return ''
  // the attachments tail, then every structural marker the thread stores or streams: {{block:N}}, {{toolcall:ID}},
  // {{cite:..}}, {{unc:..}} and the live [[S1]] / [[?u1|..]] chips (same families Message.tsx and citationMarks.ts read)
  const body = raw.indexOf(ATTACHMENTS_MARKER) >= 0 ? raw.slice(0, raw.indexOf(ATTACHMENTS_MARKER)) : raw
  let s = body.slice(0, max * 12)
  s = s
    .replace(/\{\{[^{}]*\}\}/g, ' ')
    .replace(/\[\[[^[\]]*\]\]/g, ' ')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/<[a-z_][^>]*>[\s\S]*?<\/[a-z_]+>/gi, ' ')
    .replace(/<\/?[a-z_][^>]*>/gi, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[`*_~#>|{}[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (s.length <= max) return s
  const cut = s.slice(0, max)
  const sp = cut.lastIndexOf(' ')
  return `${(sp > max / 2 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

/** Index of the turn being read: the last whose top has reached the reading line; the first before that. */
export function activeTurn(tops: readonly number[], line: number): number {
  if (tops.length === 0) return -1
  let active = 0
  for (let i = 0; i < tops.length; i++) if (tops[i]! <= line) active = i
  return active
}

export type RailStep = 'up' | 'down' | 'home' | 'end'
export function stepIndex(i: number, step: RailStep, n: number): number {
  if (step === 'home') return 0
  if (step === 'end') return n - 1
  return Math.max(0, Math.min(n - 1, i + (step === 'down' ? 1 : -1)))
}

/** "Dec 10, 11:12 PM" in the UI language; '' for a missing or invalid date. */
export function turnTimestamp(d: string | null | undefined, locale = 'en'): string {
  if (!d) return ''
  const date = new Date(d)
  if (isNaN(date.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date)
  } catch {
    return date.toLocaleString()
  }
}

export interface CardPlacementInput {
  /** the hovered dash, in viewport coordinates */
  dashTop: number
  dashBottom: number
  dashRight: number
  cardH: number
  /** the chat scroller's box: the card stays inside it, so it never covers the top bar or the composer */
  boundTop: number
  boundBottom: number
  /** when given, the bounds are also clipped to [0, viewportH] */
  viewportH?: number
  margin?: number
  gap?: number
}

/**
 * Where the hover card goes (viewport coordinates, for position: fixed): to the right of the dash, centered on it,
 * then clamped into the bounds with a margin. The rail sits at the left edge, so there is no horizontal flip.
 */
export function railCardPlacement(i: CardPlacementInput): { x: number; y: number } {
  const margin = i.margin ?? 8
  const gap = i.gap ?? 8
  const top = Math.max(i.boundTop, 0) + margin
  const bottom = Math.min(i.boundBottom, i.viewportH ?? Infinity) - margin
  const centered = (i.dashTop + i.dashBottom) / 2 - i.cardH / 2
  const y = i.cardH > bottom - top ? top : Math.min(Math.max(centered, top), bottom - i.cardH)
  return { x: i.dashRight + gap, y }
}
