// F5 (design-2-1 §4.5, §4.9): GET /api/events, the per-user realtime stream (SSE). Behind `auth` (the proxy identity); the e-mail is never read from the query.
// Stored events carry the per-user seq as the SSE `id:`; control frames (ready / resync / bye) carry none. The cursor is Last-Event-ID, else ?after=.
// A replay that cannot be read answers 503 JSON BEFORE the response becomes a stream, so the client backs off. EVENTS_PUSH=0 registers nothing (404).
import type { Express, RequestHandler } from 'express'
import { authed } from '../../routes/authed.ts'
import { cursorOf } from '../chat/routes/turns.ts'
import { auth as realAuth } from '../../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../../middleware/ensureReady.ts'
import { makeSend, openSse, sendRetry, sendWithId, startPing, SSE_PING_MS } from '../../sse.ts'
import { logger } from '../../log.ts'
import { eventHub, HubFullError } from './hub.ts'
import type { EventHub } from './hub.ts'

export interface EventRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  hub?: EventHub
  /** RATE_LIMIT_EVENTS_PER_MIN (30): connects per user per minute, per instance */
  ratePerMin?: number
  pingMs?: number
  enabled?: boolean
}

const WINDOW_MS = 60_000

export default function registerEventRoutes(app: Express, deps: EventRouteDeps = {}) {
  if (!(deps.enabled ?? process.env.EVENTS_PUSH !== '0')) return
  const auth = deps.auth ?? realAuth
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const hub = deps.hub ?? eventHub
  const perMin = deps.ratePerMin ?? (Number(process.env.RATE_LIMIT_EVENTS_PER_MIN) || 30)
  const buckets = new Map<string, number[]>()

  function limited(email: string): number {
    const now = Date.now()
    const hits = (buckets.get(email) ?? []).filter((t) => now - t < WINDOW_MS)
    if (hits.length >= perMin) {
      buckets.set(email, hits)
      return Math.max(1, Math.ceil(((hits[0] ?? now) + WINDOW_MS - now) / 1000))
    }
    hits.push(now)
    buckets.set(email, hits)
    if (buckets.size > 5000) for (const [k, v] of buckets) if (!v.some((t) => now - t < WINDOW_MS)) buckets.delete(k)
    return 0
  }

  app.get('/api/events', auth, async (req, res) => {
    const { email, token } = authed(req)
    const retryAfter = limited(email)
    if (retryAfter) {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Retry-After', String(retryAfter))
      return res.status(429).json({ error: 'rate_limited', code: 'rate_limited' })
    }
    // frames written while subscribe() replays wait here: the response is not a stream until the replay is known to be readable
    let live = false
    let gone = false
    let endAfterOpen = false
    const queue: Array<() => void> = []
    const run = (f: () => void) => (live ? f() : void queue.push(f))
    const send = makeSend(res)
    let stopPing: (() => void) | null = null
    let unsubscribe: (() => void) | null = null
    res.on('close', () => {
      gone = true
      stopPing?.()
      unsubscribe?.()
    })
    try {
      await ensureReady(authed(req))
      const after = cursorOf(req.headers['last-event-id'], req.query.after)
      unsubscribe = await hub.subscribe(email, token, after, {
        send: (seq, ev) => run(() => sendWithId(res, seq, ev)),
        control: (ev) => run(() => send(ev)),
        end: () => (live ? res.end() : void (endAfterOpen = true)),
      })
    } catch (e) {
      if (gone) return
      const busy = e instanceof HubFullError
      if (!busy) logger.warn('events: subscribe failed', { code: (e as { code?: string }).code ?? 'subscribe_failed' })
      res.setHeader('Cache-Control', 'no-store')
      return res.status(503).json(busy ? { error: 'events_busy', code: 'events_busy' } : { error: 'events_unavailable', code: 'events_unavailable' })
    }
    if (gone) {
      unsubscribe?.()
      return
    }
    openSse(res, { cacheControl: 'no-store, no-transform' })
    sendRetry(res)
    live = true
    for (const f of queue.splice(0)) f()
    if (endAfterOpen) return void res.end()
    stopPing = startPing(res, deps.pingMs ?? SSE_PING_MS)
  })
}
