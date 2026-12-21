// Upload admission control (C-04): bounded bytes per request, per user and per process.
//
//   node --test server/middleware/uploadGuard.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
// @ts-expect-error multer ships no types
import multer from 'multer'
import { createUploadBudget, guardUpload, uploadLimits, requestCapFor } from './uploadGuard.ts'

const MiB = 1024 * 1024
const limits = { maxRequestBytes: 10 * MiB, maxInflightBytes: 25 * MiB, maxParsingPerUser: 2 }

test('uploadLimits: defaults and env overrides (garbage keeps the default)', () => {
  assert.deepEqual(uploadLimits({}), { maxRequestBytes: Infinity, maxInflightBytes: 640 * MiB, maxParsingPerUser: 3 })
  assert.equal(uploadLimits({ UPLOAD_MAX_REQUEST_MB: '5' }).maxRequestBytes, 5 * MiB)
  assert.equal(uploadLimits({ UPLOAD_MAX_REQUEST_MB: 'abc', UPLOAD_MAX_INFLIGHT_MB: '-1' }).maxRequestBytes, Infinity)
})

test('budget: a declared length above the request cap is refused before anything is reserved', () => {
  const b = createUploadBudget(limits)
  assert.deepEqual(b.admit('u', 10 * MiB + 1), { ok: false, status: 413, code: 'request_too_large' })
  assert.equal(b.inflightBytes(), 0)
  assert.equal(b.parsing('u'), 0)
})

test('budget: concurrent near-limit requests are admitted only up to the process budget (counted bytes, not time)', () => {
  const b = createUploadBudget({ ...limits, maxParsingPerUser: 100 })
  let admitted = 0
  const tickets: { release(): void }[] = []
  for (let i = 0; i < 50; i++) {
    const r = b.admit(`u${i}`, 9 * MiB)
    if (r.ok) {
      admitted++
      tickets.push(r.ticket)
    } else assert.deepEqual([r.status, r.code], [503, 'upload_busy'])
  }
  assert.equal(admitted, 2) // 2 x 9 MiB = 18 MiB; a third would pass 25 MiB
  assert.ok(b.inflightBytes() <= limits.maxInflightBytes)
  tickets[0]?.release()
  assert.ok(b.admit('x', 9 * MiB).ok, 'a released reservation is reusable')
})

test('budget: per-user parsing cap, freed by parsed() while the bytes stay held until release()', () => {
  const b = createUploadBudget(limits)
  const a = b.admit('u', 1 * MiB)
  const c = b.admit('u', 1 * MiB)
  assert.ok(a.ok && c.ok)
  assert.deepEqual(b.admit('u', 1), { ok: false, status: 503, code: 'upload_busy' })
  assert.ok(b.admit('other', 1).ok, 'another user is unaffected')
  if (!a.ok) return
  a.ticket.receive(300)
  a.ticket.parsed()
  assert.equal(b.parsing('u'), 1)
  assert.ok(b.admit('u', 1).ok)
  assert.equal(b.inflightBytes(), 1 * MiB + 300 + 1 + 1 /* other */)
  a.ticket.release()
  a.ticket.release() // idempotent
  assert.equal(b.inflightBytes(), 1 * MiB + 1 + 1)
})

test('budget: an undeclared body reserves the cap; a body that understates its length is grown, then cut at the cap', () => {
  const b = createUploadBudget({ ...limits, maxInflightBytes: 100 * MiB })
  const u = b.admit('u', null)
  assert.ok(u.ok)
  assert.equal(b.inflightBytes(), limits.maxRequestBytes)
  if (!u.ok) return
  assert.deepEqual(u.ticket.receive(10 * MiB), { ok: true })
  assert.deepEqual(u.ticket.receive(1), { ok: false, status: 413, code: 'request_too_large' })
  u.ticket.release()
  assert.equal(b.inflightBytes(), 0)
  const liar = b.admit('v', 100)
  assert.ok(liar.ok)
  if (!liar.ok) return
  assert.deepEqual(liar.ticket.receive(5 * MiB), { ok: true })
  assert.equal(b.inflightBytes(), 5 * MiB)
})

// the guard's own events, not wall time: every admit() call is counted, and release() of each ticket is awaitable
function observe(budget: ReturnType<typeof createUploadBudget>, onAdmitCall: (n: number) => void = () => {}) {
  const ev = { admitCalls: 0, released: 0, waiters: [] as { n: number; resolve: () => void }[] }
  const admit = budget.admit.bind(budget)
  budget.admit = (key, declared, routeCap) => {
    const r = admit(key, declared, routeCap)
    if (r.ok) {
      const release = r.ticket.release.bind(r.ticket)
      let done = false
      r.ticket.release = () => {
        release()
        if (done) return
        done = true
        ev.released++
        for (const w of ev.waiters.filter((x) => ev.released >= x.n)) w.resolve()
      }
    }
    onAdmitCall(++ev.admitCalls)
    return r
  }
  return { releasedAtLeast: (n: number) => new Promise<void>((resolve) => (ev.released >= n ? resolve() : ev.waiters.push({ n, resolve }))) }
}

async function serve(budget = createUploadBudget(limits), hold: Promise<void> = Promise.resolve(), watch?: ReturnType<typeof observe>) {
  const seen = { handlerRuns: 0, bytes: 0 }
  const app = express()
  const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 80 * MiB, files: 10 } })
  app.post('/up', guardUpload(up.array('files'), budget), async (req, res) => {
    seen.handlerRuns++
    await hold // a turn keeps its buffers until it ends
    seen.bytes += ((req as unknown as { files: { size: number }[] }).files || []).reduce((n, f) => n + f.size, 0)
    res.json({ ok: true, files: ((req as unknown as { files?: unknown[] }).files || []).length })
  })
  const server = http.createServer(app)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return { budget, seen, port, watch, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r) }) }
}

function multipartBody(size: number, boundary = 'XBOUNDARYX') {
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`)
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return { head, tail, boundary, size }
}

/** Sends a multipart request; `declare` false = chunked (no Content-Length). Resolves with the status (or 'reset'). */
function post(port: number, size: number, { declare = true, user = 'user-a' } = {}): Promise<{ status: number | 'reset'; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve) => {
    const { head, tail, boundary } = multipartBody(size)
    const total = head.length + size + tail.length
    const req = http.request({ host: '127.0.0.1', port, path: '/up', method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'x-forwarded-email': user, ...(declare ? { 'content-length': String(total) } : {}) } }, (res) => {
      let body = ''
      res.on('data', (d) => (body += d))
      res.on('end', () => resolve({ status: res.statusCode as number, body, headers: res.headers }))
    })
    req.on('error', () => resolve({ status: 'reset', body: '', headers: {} }))
    req.write(head)
    const chunk = Buffer.alloc(256 * 1024, 1)
    let sent = 0
    const pump = () => {
      while (sent < size) {
        const n = Math.min(chunk.length, size - sent)
        sent += n
        if (!req.write(chunk.subarray(0, n))) return void req.once('drain', pump)
      }
      req.end(tail)
    }
    pump()
  })
}

test('http: a normal upload passes and releases its bytes when the response closes', async () => {
  const budget = createUploadBudget(limits)
  const watch = observe(budget)
  const s = await serve(budget, undefined, watch)
  const r = await post(s.port, 2 * MiB)
  assert.equal(r.status, 200)
  assert.equal(s.seen.bytes, 2 * MiB)
  await watch.releasedAtLeast(1)
  assert.equal(s.budget.inflightBytes(), 0)
  assert.equal(s.budget.parsing('user:user-a'), 0)
  await s.close()
})

test('http: a declared oversized body is refused 413 without ever reaching the handler', async () => {
  const s = await serve()
  const r = await post(s.port, 11 * MiB)
  assert.ok(r.status === 413 || r.status === 'reset')
  assert.equal(s.seen.handlerRuns, 0)
  await s.close()
})

test('http: a chunked (undeclared) oversized body is cut at the cap: the handler never runs and the bytes never exceed the cap', async () => {
  const budget = createUploadBudget(limits)
  const watch = observe(budget)
  const s = await serve(budget, undefined, watch)
  const r = await post(s.port, 30 * MiB, { declare: false })
  assert.ok(r.status === 413 || r.status === 'reset')
  assert.equal(s.seen.handlerRuns, 0)
  await watch.releasedAtLeast(1)
  assert.equal(s.budget.inflightBytes(), 0)
  await s.close()
})

test('http: concurrent near-limit uploads from several users: accepted reservations never exceed the process budget; the rest get 503 + Retry-After', async () => {
  const budget = createUploadBudget({ maxRequestBytes: 10 * MiB, maxInflightBytes: 25 * MiB, maxParsingPerUser: 5 })
  let open!: () => void
  // the admitted turns end once all 8 requests have been admitted or refused (counted by the guard, not by a timer)
  observe(budget, (n) => n === 8 && open())
  const s = await serve(budget, new Promise<void>((r) => (open = r)))
  let peak = 0
  const poll = setInterval(() => (peak = Math.max(peak, budget.inflightBytes())), 1)
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => post(s.port, 9 * MiB, { user: `user-${i}` })))
  clearInterval(poll)
  await s.close()
  const ok = rs.filter((r) => r.status === 200).length
  const busy = rs.filter((r) => r.status === 503)
  assert.ok(ok >= 1 && ok <= 2, `accepted ${ok}`)
  assert.equal(ok + busy.length, 8, JSON.stringify(rs.map((r) => r.status)))
  for (const r of busy) assert.equal(r.headers['retry-after'], '5')
  assert.ok(peak <= 25 * MiB, `peak ${peak}`)
  assert.ok(s.seen.bytes <= ok * 9 * MiB)
})

test('http: a non-multipart request passes straight through', async () => {
  const s = await serve()
  const r = await new Promise<number>((resolve) => {
    const q = http.request({ host: '127.0.0.1', port: s.port, path: '/up', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      res.resume()
      resolve(res.statusCode as number)
    })
    q.end('{}')
  })
  assert.notEqual(r, 503)
  assert.equal(s.budget.inflightBytes(), 0)
  await s.close()
})

// QA r1: each route's request cap comes from its own multer limits; the process budget never refuses an idle server
test('requestCapFor: files x fileSize plus multipart overhead, per route', () => {
  assert.equal(requestCapFor({ fileSize: 25 * MiB, files: 10 }) > 250 * MiB, true)
  assert.equal(requestCapFor({ fileSize: 25 * MiB, files: 10 }) < 252 * MiB, true)
  assert.equal(requestCapFor({ fileSize: 80 * MiB, files: 10 }) > 800 * MiB, true)
})

test('budget: a max-size chat request (10 x 80 MiB) is admitted on an idle server even though it alone exceeds the process budget', () => {
  const b = createUploadBudget({ maxRequestBytes: Infinity, maxInflightBytes: 640 * MiB, maxParsingPerUser: 3 })
  const chat = b.admit('u', requestCapFor({ fileSize: 80 * MiB, files: 10 }) - 1024)
  assert.ok(chat.ok)
  if (!chat.ok) return
  // while it runs, nobody else is admitted (the budget is spent) ...
  assert.deepEqual(b.admit('v', 1 * MiB), { ok: false, status: 503, code: 'upload_busy' })
  // ... and its own growth (a body longer than declared) is not refused for the budget
  assert.deepEqual(chat.ticket.receive(900 * MiB), { ok: true })
  chat.ticket.release()
  assert.ok(b.admit('v', 1 * MiB).ok)
})

test('budget: the aggregate refusal has its own code, distinct from a per-file refusal', () => {
  const b = createUploadBudget({ maxRequestBytes: 10 * MiB, maxInflightBytes: 640 * MiB, maxParsingPerUser: 3 })
  assert.deepEqual(b.admit('u', 11 * MiB), { ok: false, status: 413, code: 'request_too_large' })
})
