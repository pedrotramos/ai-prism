// Server-Sent Events for the turn routes (chat, continue, regenerate): one
// place for the response headers and the event writer, so the three routes
// stream identically.

// Switches the response to an SSE stream. Buffering is disabled end to end
// (no-transform for compressing proxies, X-Accel-Buffering for nginx-style
// ones) so each token reaches the browser as it is produced.
// the slice of the Express response the stream touches
interface SseRes {
  setHeader(name: string, value: string): unknown
  flushHeaders?: () => void
  writableEnded?: boolean
  write(chunk: string): unknown
}

export function openSse(res: SseRes, o: { cacheControl?: string } = {}): void {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', o.cacheControl ?? 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders?.()
}

// Returns send(obj): writes one `data:` event, and is a no-op once the
// response has ended (client gone, or the route already closed the stream).
export function makeSend(res: SseRes) {
  return (obj: unknown): void => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`)
  }
}

// ---- resumable streams (v2-scope runner-t2) ----
//
// A detached turn numbers every event (`seq`, 1-based, monotonic per run) and sends it as the SSE `id:` field , so a client that lost the stream
// re-attaches with `Last-Event-ID` (or `?after=`) and gets the events after that cursor, with no gap and no repeat (WHATWG SSE).

/** The ping comment of an idle stream (proxies and the Apps edge drop a silent connection). Comments are ignored by every SSE parser. */
export const SSE_PING_MS = 15_000
/** The reconnect delay a browser's EventSource would use (ms). */
export const SSE_RETRY_MS = 2000

/**
 * Writes one numbered event as ONE block: `id: <seq>` then `data: <json>` (WHATWG SSE). A native EventSource then sees `lastEventId` on the
 * dispatched event and sends `Last-Event-ID` on its reconnect. Every reader of the app's streams takes the data wherever the `id:` line is
 * (shared/sse.ts). No-op once the response ended.
 */
export function sendWithId(res: SseRes, seq: number, obj: unknown): void {
  if (!res.writableEnded) res.write(`id: ${seq}\ndata: ${JSON.stringify(obj)}\n\n`)
}

/** `retry: 2000`, once per stream, before the first event. */
export function sendRetry(res: SseRes, ms: number = SSE_RETRY_MS): void {
  if (!res.writableEnded) res.write(`retry: ${ms}\n\n`)
}

/** `: ping` every `ms` while the response is open. Returns stop(); the timer is unref'd, so it never keeps the process alive. */
export function startPing(res: SseRes, ms: number = SSE_PING_MS): () => void {
  const h = setInterval(() => {
    if (res.writableEnded) return
    try {
      res.write(': ping\n\n')
    } catch {
      // a socket that died under the write: the close handler cleans up
    }
  }, ms)
  h.unref?.()
  return () => clearInterval(h)
}
