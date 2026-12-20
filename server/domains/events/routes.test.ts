// F5 (design-2-1 §4.10): GET /api/events over HTTP with a real EventHub on a fake store. Headers, retry, ping, cursor precedence, 401, 429, 503,
// and every frame parsed by shared/sse.ts + the zod contract. No database.
//
//   node --test server/domains/events/routes.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import type { AddressInfo } from 'node:net'
import { authed } from '../../routes/authed.ts'
import { parseSseEvents } from '../../../shared/sse.ts'
import { userEventSchema } from '../../../shared/contracts/userEvents.ts'
import { EventHub } from './hub.ts'
import registerEventRoutes from './routes.ts'

type Row = { seq: number; kind: string; payload: Record<string, unknown>; at: string }
function setup(o: { rows?: Record<string, Row[]>; fail?: boolean; ratePerMin?: number; pingMs?: number; maxTotal?: number } = {}) {
  const rows = o.rows ?? {}
  const reads: Array<{ email: string; after: number }> = []
  const store = {
    async read(email: string, _t: string, after: number, limit: number) {
      reads.push({ email, after })
      if (o.fail) throw new Error('db down')
      const all = rows[email] ?? []
      return { events: all.filter((r) => r.seq > after).slice(0, limit), head: all.at(-1)?.seq ?? 0, oldest: all[0]?.seq ?? null }
    },
    async heads(emails: string[]) {
      return new Map(emails.map((e) => [e, (rows[e] ?? []).at(-1)?.seq ?? 0]))
    },
  }
  const hub = new EventHub({ pollMs: 0, maxLifeMs: 600_000, maxPerUser: 4, maxTotal: o.maxTotal ?? 100, store })
  const app = express()
  registerEventRoutes(app, {
    auth: (req: Request, res: Response, next: NextFunction) => {
      const email = req.headers['x-test-email'] as string
      if (!email) return res.status(401).json({ error: 'no identity' })
      authed(req).email = email
      authed(req).token = 'obo'
      next()
    },
    ensureReady: async () => {},
    hub,
    ratePerMin: o.ratePerMin ?? 30,
    pingMs: o.pingMs,
  } as never)
  return new Promise<{ base: string; reads: typeof reads; hub: EventHub; close: () => Promise<void> }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, reads, hub, close: async () => { await hub.close('shutdown'); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())) } }))
  })
}
const row = (seq: number, kind = 'schedule_run_finished'): Row => ({ seq, kind, payload: { scheduleId: '1', runId: 'r' + seq, sessionId: null, status: 'succeeded' }, at: '2026-01-01T00:00:00.000Z' })

/** Reads the stream until `until(text)` or the timeout, then aborts. */
async function stream(url: string, headers: Record<string, string>, until: (t: string) => boolean, ms = 2000) {
  const ac = new AbortController()
  const res = await fetch(url, { headers, signal: ac.signal })
  let text = ''
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    const stop = setTimeout(() => ac.abort(), ms)
    try {
      while (!until(text)) {
        const { value, done } = await reader.read()
        if (done) break
        text += dec.decode(value)
      }
    } catch {}
    clearTimeout(stop)
  }
  ac.abort()
  return { res, text }
}
const ME = { 'x-test-email': 'ana@x' }

test('401 without identity; the e-mail is never read from the query', async () => {
  const h = await setup({ rows: { 'bob@x': [row(1)] } })
  try {
    assert.equal((await fetch(`${h.base}/api/events`)).status, 401)
    const { text } = await stream(`${h.base}/api/events?email=bob@x&user=bob@x`, ME, (t) => t.includes('"ready"'))
    assert.doesNotMatch(text, /schedule_run_finished/)
    assert.deepEqual(h.reads.map((r) => r.email), ['ana@x'])
  } finally { await h.close() }
})

test('SSE headers, one retry line, the replay with ids, then ready; every frame passes the zod contract', async () => {
  const h = await setup({ rows: { 'ana@x': [row(1), row(2), row(3)] } })
  try {
    const { res, text } = await stream(`${h.base}/api/events`, ME, (t) => t.includes('"ready"'))
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type')!, /text\/event-stream/)
    assert.match(res.headers.get('cache-control')!, /no-transform/)
    assert.match(res.headers.get('cache-control')!, /no-store|no-cache/)
    assert.equal(res.headers.get('x-accel-buffering'), 'no')
    assert.equal((text.match(/^retry: 2000$/gm) ?? []).length, 1)
    assert.ok(text.indexOf('retry: 2000') < text.indexOf('id: 1'))
    const frames = parseSseEvents(text)
    assert.deepEqual(frames.map((f) => f.id), [1, 2, 3, null], 'stored events carry their seq, the control frame none')
    for (const f of frames) assert.equal(userEventSchema.safeParse(f.event).success, true, JSON.stringify(f.event))
    assert.deepEqual(frames.at(-1)!.event, { type: 'ready', v: 1, head: 3 })
  } finally { await h.close() }
})

test('Last-Event-ID wins over ?after=; ?after= is used when there is no header', async () => {
  const h = await setup({ rows: { 'ana@x': [row(1), row(2), row(3), row(4)] } })
  try {
    const a = await stream(`${h.base}/api/events?after=1`, { ...ME, 'last-event-id': '3' }, (t) => t.includes('"ready"'))
    assert.deepEqual(parseSseEvents(a.text).map((f) => f.id), [4, null])
    const b = await stream(`${h.base}/api/events?after=2`, ME, (t) => t.includes('"ready"'))
    assert.deepEqual(parseSseEvents(b.text).map((f) => f.id), [3, 4, null])
    const c = await stream(`${h.base}/api/events?after=banana`, ME, (t) => t.includes('"ready"'))
    assert.deepEqual(parseSseEvents(c.text).map((f) => f.id), [1, 2, 3, 4, null])
  } finally { await h.close() }
})

test('after > head answers resync reset then ready (no replay)', async () => {
  const h = await setup({ rows: { 'ana@x': [row(1)] } })
  try {
    const { text } = await stream(`${h.base}/api/events?after=50`, ME, (t) => t.includes('"ready"'))
    assert.deepEqual(parseSseEvents(text).map((f) => f.event.type + (f.event.reason ? ':' + f.event.reason : '')), ['resync:reset', 'ready'])
  } finally { await h.close() }
})

test('a ": ping" comment arrives while idle (SSE_PING_MS)', async () => {
  const h = await setup({ pingMs: 30 })
  try {
    const { text } = await stream(`${h.base}/api/events`, ME, (t) => t.includes(': ping'))
    assert.match(text, /^: ping$/m)
  } finally { await h.close() }
})

test('a replay that fails answers 503 JSON before any SSE, with no-store', async () => {
  const h = await setup({ fail: true })
  try {
    const res = await fetch(`${h.base}/api/events`, { headers: ME })
    assert.equal(res.status, 503)
    assert.match(res.headers.get('content-type')!, /json/)
    assert.match(res.headers.get('cache-control')!, /no-store/)
    assert.deepEqual(await res.json(), { error: 'events_unavailable', code: 'events_unavailable' })
  } finally { await h.close() }
})

test('maxTotal reached answers 503 events_busy', async () => {
  const h = await setup({ maxTotal: 0 })
  try {
    const res = await fetch(`${h.base}/api/events`, { headers: ME })
    assert.equal(res.status, 503)
    assert.equal(((await res.json()) as { code: string }).code, 'events_busy')
  } finally { await h.close() }
})

test('the per-minute bucket (per user, per instance): the next connect past it answers 429 with Retry-After; another user is not affected', async () => {
  const h = await setup({ ratePerMin: 2 })
  try {
    for (let i = 0; i < 2; i++) assert.equal((await stream(`${h.base}/api/events`, ME, (t) => t.includes('"ready"'))).res.status, 200)
    const r = await fetch(`${h.base}/api/events`, { headers: ME })
    assert.equal(r.status, 429)
    assert.ok(Number(r.headers.get('retry-after')) >= 1)
    assert.equal((await stream(`${h.base}/api/events`, { 'x-test-email': 'bia@x' }, (t) => t.includes('"ready"'))).res.status, 200)
  } finally { await h.close() }
})

test('EVENTS_PUSH=0 registers no route (404): the client keeps its focus reloads', async () => {
  const app = express()
  const prev = process.env.EVENTS_PUSH
  process.env.EVENTS_PUSH = '0'
  try { registerEventRoutes(app, {} as never) } finally { if (prev === undefined) delete process.env.EVENTS_PUSH; else process.env.EVENTS_PUSH = prev }
  const server = await new Promise<import('node:http').Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  try {
    assert.equal((await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/events`)).status, 404)
  } finally { await new Promise<void>((r) => server.close(() => r())) }
})
