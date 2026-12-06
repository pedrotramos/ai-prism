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
export function parseSseEvents(text: string): Array<{ id: number | null; event: any }> {
  const out: Array<{ id: number | null; event: any }> = []
  for (const block of String(text).split('\n\n')) {
    const data = sseData(block)
    if (data === null) continue
    try {
      const id = sseId(block)
      out.push({ id: id !== null && /^\d+$/.test(id) ? Number(id) : null, event: JSON.parse(data) })
    } catch {
      // a block that is not JSON costs only itself
    }
  }
  return out
}
