import { turnEventSchema, type TurnEvent } from './contracts/turnEvents.ts'

// One reader of an SSE block, shared by the client, the scripts and the tests (v2-scope runner-t2).
//
// A block is what sits between two blank lines. The app's turn streams write `id: <seq>` and `data: <json>` in the SAME block (WHATWG SSE: a native
// EventSource then sees `lastEventId` on each dispatched event and sends `Last-Event-ID` on reconnect), in either order; `retry:` and `: ping`
// blocks carry no data. These helpers take the `data` of a block wherever the `id:` line is, and never throw.

/** The `data:` payload of one block (multiple data lines joined with "\n", as the spec says), or null for a block with no data (retry, ping, id only). */
export function sseData(block: string): string | null {
  const lines: string[] = []
  for (const line of String(block).split('\n')) {
    if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''))
  }
  return lines.length ? lines.join('\n') : null
}

/** The `id:` of one block, or null. */
export function sseId(block: string): string | null {
  for (const line of String(block).split('\n')) {
    if (line.startsWith('id:')) return line.slice(3).replace(/^ /, '').trim()
  }
  return null
}

/** Every JSON event of an SSE text in order, each with the id of its own block (null without one). A block that is not JSON is skipped. */
export function parseSseEvents(text: string): Array<{ id: number | null; event: any }>
/** Typed overload: the events are validated against the turn contract; a frame that does not match is dropped (use parseTurnEvents to see why). */
export function parseSseEvents(text: string, schema: typeof turnEventSchema): Array<{ id: number | null; event: TurnEvent }>
export function parseSseEvents(text: string, schema?: typeof turnEventSchema): Array<{ id: number | null; event: any }> {
  const out: Array<{ id: number | null; event: any }> = []
  for (const block of String(text).split('\n\n')) {
    const data = sseData(block)
    if (data === null) continue
    try {
      const id = sseId(block)
      const event = JSON.parse(data)
      if (schema && !schema.safeParse(event).success) continue
      out.push({ id: id !== null && /^\d+$/.test(id) ? Number(id) : null, event })
    } catch {
      // a block that is not JSON costs only itself
    }
  }
  return out
}

export interface TurnFrameIssue {
  /** The `type` the frame claimed (null when it had none). */
  type: string | null
  /** Dotted paths and zod codes only: never the frame's values. */
  issues: Array<{ path: string; code: string }>
}

/** Parse a turn SSE text into typed events plus the issues of every frame that did not match the contract. Never throws. */
export function parseTurnEvents(text: string): { events: Array<{ id: number | null; event: TurnEvent }>; issues: TurnFrameIssue[] } {
  const events: Array<{ id: number | null; event: TurnEvent }> = []
  const issues: TurnFrameIssue[] = []
  for (const { id, event } of parseSseEvents(text)) {
    const r = turnEventSchema.safeParse(event)
    if (r.success) events.push({ id, event: r.data })
    else issues.push({ type: typeof event?.type === 'string' ? event.type : null, issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code })) })
  }
  return { events, issues }
}
