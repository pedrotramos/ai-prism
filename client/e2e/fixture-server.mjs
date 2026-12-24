#!/usr/bin/env node
// Static server for the e2e/a11y job: serves the built client (client/dist)
// and answers /api/* from recorded fixtures (client/e2e/fixtures/api.json), so
// the browser runs the real SPA with no backend, database or AI Gateway.
//
//   node client/e2e/fixture-server.mjs [--port 4173]
//
// A request without a fixture gets a JSON 404 and is listed at
// GET /__fixtures/misses, so a screen that starts calling a new endpoint shows
// up in the report instead of silently rendering an error state.
//
// Every response carries the production security headers (the same
// securityHeaders() + security() functions server/middleware installs), so the
// suites run the SPA under the real enforced and report-only CSP. CSP reports
// POSTed to /api/csp-report are summarised like production and listed at
// GET /__fixtures/csp-reports (POST /__fixtures/csp-reports/reset empties the list, so a spec reads only its own).
import http from 'node:http'
import { readFileSync, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { securityHeaders } from '../../server/securityHeaders.ts'
import { security, summarizeCspReports } from '../../server/middleware/security.ts'
import { viewResponseHeaders } from '../../server/domains/mcp/mcpApps.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(HERE, '..', 'dist')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.webmanifest': 'application/manifest+json' }

export function fixtureKey(method, url) {
  const u = new URL(url, 'http://x')
  return `${method.toUpperCase()} ${u.pathname}${u.search}`
}

// MCP Apps (W4-5): the View route with the headers of the REAL builder (server/domains/mcp/mcpApps.ts), a context answer, a recording tool-call
// endpoint and the feature status. The View is client/e2e/fixtures/mcp-app-view.html; every id serves it.
const MCP_APP_VIEW = path.join(HERE, 'fixtures', 'mcp-app-view.html')
const MCP_APP_CSP = { connectDomains: ['https://api.example.com'], resourceDomains: [], frameDomains: [], baseUriDomains: [] }
const MCP_APP_HOSTS = { appHost: '127.0.0.1', workspaceHost: 'adb-1.1.azuredatabricks.net' }

// A detached run (v2-scope runner-t3): the server side of "re-attach to a running turn". One scripted run per fixture server, configured by
// POST /__fixtures/turn/reset {sessionId, status: 'running' | 'interrupted'}; frames carry `id:` (the seq) and `data:` in one block, like the real
// route (server/domains/chat/routes/turns.ts). GET /api/turns/:id/events replays `seq > after` (query or Last-Event-ID) and is HELD OPEN until
// /__fixtures/turn/release (answer completes), /drop (the connection is cut, no run_end: a network blip) or a POST .../cancel (the run ends stopped).
// /__fixtures/turn/state lists every attach's `after` and the number of cancels. Any other chat probes to a plain 204.
const eventSubs = new Set()
let eventSeq = 0
const TURN_RUN_ID = '00000000-0000-4000-8000-000000000027'
const sseFrame = (seq, event) => `id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`
function newTurnState() {
  return { sessionId: null, status: null, frames: [], subs: new Set(), attaches: [], cancels: 0 }
}

export async function startFixtureServer({ port = 4173, host = '127.0.0.1', fixtures, dist = DIST, env = process.env, origins = ['https://cdn.allowed.example'] } = {}) {
  const fx = fixtures || JSON.parse(readFileSync(path.join(HERE, 'fixtures', 'api.json'), 'utf8'))
  if (!existsSync(path.join(dist, 'index.html'))) throw new Error(`no ${dist}/index.html: run npm run build:client first`)
  const misses = new Map()
  const cspReports = []
  const mcpAppCalls = []
  let turn = newTurnState()
  const turnEnd = (status) => {
    turn.status = status
    for (const res of turn.subs) {
      res.write(`data: ${JSON.stringify({ type: 'run_end', status })}\n\n`)
      res.end()
    }
    turn.subs.clear()
  }
  const turnPush = (event) => {
    const seq = turn.frames.length + 1
    turn.frames.push({ seq, event })
    for (const res of turn.subs) res.write(sseFrame(seq, event))
  }
  const readJson = (req) =>
    new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
        } catch {
          resolve({})
        }
      })
    })
  // `env` / `origins` let a spec start its own instance: CSP_EGRESS=report (the emergency path) or an empty allowlist.
  // The REAL enforced CSP, with ONE admin-allowlisted fixture origin (the product's own `origins` input,
  // as app_settings.external_asset_origins would feed it), so the allowed-image case of md-exfil-t4.spec.mjs
  // really loads under enforcement. The host does not resolve; specs intercept it with page.route.
  const headerMiddleware = [securityHeaders({ env, origins: () => origins }), security({ log: () => {} })]
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    // a GET view of the request: the middleware only sets headers here
    for (const mw of headerMiddleware) mw({ method: 'GET', path: u.pathname, headers: req.headers }, res, () => {})
    if (u.pathname === '/__fixtures/csp-reports/reset' && req.method === 'POST') {
      cspReports.length = 0
      res.writeHead(204).end()
      return
    }
    if (u.pathname === '/__fixtures/csp-reports') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(cspReports))
    }
    if (u.pathname === '/api/csp-report' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          cspReports.push(...summarizeCspReports(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        } catch {}
        res.writeHead(204).end()
      })
      return
    }
    if (u.pathname.startsWith('/__fixtures/turn/')) {
      const json = (body) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (u.pathname === '/__fixtures/turn/state') return json({ attaches: turn.attaches, cancels: turn.cancels, status: turn.status })
      if (u.pathname === '/__fixtures/turn/drop') {
        for (const r of turn.subs) r.destroy()
        turn.subs.clear()
        return json({ ok: true })
      }
      if (u.pathname === '/__fixtures/turn/release') {
        turnPush({ type: 'token', value: 'ld' })
        turnPush({ type: 'done' })
        turnEnd('succeeded')
        return json({ ok: true })
      }
      if (u.pathname === '/__fixtures/turn/reset') {
        return readJson(req).then((body) => {
          for (const r of turn.subs) r.destroy()
          turn = newTurnState()
          turn.sessionId = String(body.sessionId)
          turn.status = body.status
          turn.frames = [
            { seq: 1, event: { type: 'run', runId: TURN_RUN_ID, seq: 1 } },
            { seq: 2, event: { type: 'token', value: 'Hello ' } },
            { seq: 3, event: { type: 'token', value: 'wor' } },
          ]
          json({ ok: true })
        })
      }
    }
    // the turns the user left (bg-turns): none here; the client reads the list on every load and opens/marks are accepted, none is a fixture miss
    if (u.pathname === '/api/turns/unread' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ unread: [], running: [] }))
    }
    if (/^\/api\/sessions\/\d+\/turn\/opened$/.test(u.pathname) && req.method === 'POST') return res.writeHead(204).end()
    const turnProbe = /^\/api\/sessions\/(\d+)\/turn$/.exec(u.pathname)
    // every other chat has no run: opening it is a plain 204 (the client probes on open, and a probe is not a fixture miss)
    if (turnProbe && req.method === 'GET') {
      if (turn.sessionId !== turnProbe[1] || (turn.status !== 'running' && turn.status !== 'interrupted')) return res.writeHead(204).end()
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ runId: TURN_RUN_ID, status: turn.status, lastSeq: turn.frames.length, route: 'send', startedAt: new Date().toISOString() }))
    }
    // F5: the tab's per-user push stream (GET /api/events). The fixtures have no events to push: an idle stream, held open, is not a fixture miss or a 404 in the console
    if (u.pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('retry: 60000\n\n')
      res.write(`data: ${JSON.stringify({ type: 'ready', v: 1, head: eventSeq })}\n\n`) // history (none) is over: later frames are live
      eventSubs.add(res)
      res.on('close', () => eventSubs.delete(res))
      return
    }
    // e2e hook (fb-sidebar): pushes one frame to every open /api/events stream, as the server's outbox would for a change made in another tab
    if (u.pathname === '/__e2e/emit-event' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const frame = `id: ${++eventSeq}\ndata: ${JSON.stringify({ ...JSON.parse(body || '{}'), seq: eventSeq, at: new Date().toISOString() })}\n\n`
        for (const r of eventSubs) r.write(frame)
        res.writeHead(204).end()
      })
      return
    }
    if (u.pathname === `/api/turns/${TURN_RUN_ID}/events` && req.method === 'GET') {
      const raw = req.headers['last-event-id'] || u.searchParams.get('after') || '0'
      const after = Number(raw) > 0 ? Number(raw) : 0
      turn.attaches.push(after)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write('retry: 2000\n\n')
      for (const f of turn.frames) if (f.seq > after) res.write(sseFrame(f.seq, f.event))
      res.write(`data: ${JSON.stringify({ type: 'replay_end' })}\n\n`) // the live point, as the real route sends it
      if (turn.status === 'running') {
        turn.subs.add(res)
        res.on('close', () => turn.subs.delete(res))
      } else {
        res.write(`data: ${JSON.stringify({ type: 'run_end', status: turn.status })}\n\n`)
        res.end()
      }
      return
    }
    if (u.pathname === `/api/turns/${TURN_RUN_ID}/cancel` && req.method === 'POST') {
      req.resume()
      turn.cancels++
      if (turn.status === 'running') {
        turnPush({ type: 'notice', message: 'ℹ️ You stopped this reply; the text above is partial.' })
        turnPush({ type: 'done' })
        turnEnd('cancelled')
      }
      res.writeHead(202, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ state: 'cancelling' }))
    }
    if (u.pathname === '/__fixtures/misses') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify([...misses.entries()].map(([key, count]) => ({ key, count }))))
    }
    if (u.pathname === '/__fixtures/mcp-app-calls') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(mcpAppCalls))
    }
    if (u.pathname === '/api/mcp-apps/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ enabled: true }))
    }
    // SH8: opening a chat reads its session payload (`share`, `busy`) once, and the sidebar lists the shares received: neither is a
    // fixture miss. A chat nobody shares (share: null) and nothing received are the baseline every other spec runs on.
    const sessionPayload = /^\/api\/sessions\/(\d+)$/.exec(u.pathname)
    if (sessionPayload && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ session: { id: sessionPayload[1], share: null, rank: 4 }, role: null, share: null, busy: null }))
    }
    if (u.pathname === '/api/shares' && req.method === 'GET' && u.searchParams.get('direction') === 'in') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ items: [], nextCursor: null }))
    }
    // charts-c8: a chat card asks for its artifact's thumbnail; the fixture has nothing to draw, so it answers like the real route does then (204), and the card keeps its kind icon
    if (/^\/api\/artifacts\/(deck|spreadsheet|document)\/[^/]+\/thumbnail$/.test(u.pathname) && req.method === 'GET') {
      res.writeHead(204, { 'content-type': 'image/svg+xml; charset=utf-8' })
      return res.end()
    }
    const appView = /^\/api\/mcp-apps\/view\/(\d+)$/.exec(u.pathname)
    if (appView && req.method === 'GET') {
      if (req.headers['sec-fetch-dest'] !== 'iframe') {
        res.writeHead(400, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'bad_fetch_dest', code: 'bad_fetch_dest' }))
      }
      // the View's own policy replaces the app-wide one, and the report-only policy does not apply to it
      res.removeHeader('Content-Security-Policy-Report-Only')
      res.removeHeader('Reporting-Endpoints')
      for (const [k, v] of Object.entries(viewResponseHeaders(MCP_APP_CSP, MCP_APP_HOSTS))) res.setHeader(k, v)
      res.writeHead(200)
      return res.end(readFileSync(MCP_APP_VIEW))
    }
    const appCtx = /^\/api\/mcp-apps\/(\d+)\/context$/.exec(u.pathname)
    if (appCtx && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ toolInput: { series: 'a' }, toolResult: { content: [{ type: 'text', text: 'chart ready' }], structuredContent: { points: [1, 2, 3] } }, serviceName: 'main.apps.chart', toolName: 'show_chart', csp: MCP_APP_CSP }))
    }
    if (/^\/api\/mcp-apps\/\d+\/tools\/call$/.test(u.pathname) && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        let body = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {}
        mcpAppCalls.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ content: [{ type: 'text', text: 'refreshed' }] }))
      })
      return
    }
    if (u.pathname.startsWith('/api/')) {
      req.resume()
      const key = fixtureKey(req.method, req.url)
      const hit = fx.routes[key] || fx.routes[`${req.method.toUpperCase()} ${u.pathname}`]
      if (!hit) {
        misses.set(key, (misses.get(key) || 0) + 1)
        res.writeHead(404, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'no fixture for this request' }))
      }
      const body = hit.encoding === 'base64' ? Buffer.from(hit.body, 'base64') : hit.body
      res.writeHead(hit.status, { 'content-type': hit.contentType || 'application/json' })
      return res.end(body)
    }
    let decoded
    try {
      decoded = decodeURIComponent(u.pathname)
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' })
      return res.end('bad request')
    }
    let file = path.join(dist, decoded)
    // anything that resolves outside dist (incl. a sibling like dist-x/) gets the SPA shell
    const rel = path.relative(dist, file)
    const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    if (!inside || !existsSync(file) || statSync(file).isDirectory()) file = path.join(dist, 'index.html')
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' })
    res.end(readFileSync(file))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  return {
    url: `http://${host}:${server.address().port}`,
    misses: () => [...misses.keys()],
    close: () =>
      new Promise((r) => {
        server.close(() => r())
        server.closeAllConnections() // keep-alive sockets would hold close() open
      }),
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--port')
  const s = await startFixtureServer({ port: i >= 0 ? Number(process.argv[i + 1]) : 4173 })
  process.stdout.write(`fixture server on ${s.url}\n`)
}
