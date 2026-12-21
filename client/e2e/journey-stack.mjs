// The real server for the schedules journey (sched-g-journey-e2e, design-schedules-jobs.md §15.9 T-journey part 1): server/app.ts on a local Postgres, a stub of the
// Databricks platform (OIDC authorize/token, SCIM `Me`, the AI Gateway = scripts/fake-gateway.mjs) and the schedule engine on a FAKE CLOCK. Spawned by
// client/e2e/schedules-journey.spec.mjs; it is not a spec.
//
//   node client/e2e/journey-stack.mjs            (env: JOURNEY_PORT JOURNEY_CTL_PORT JOURNEY_STUB_PORT PGPORT, see the spec)
//
// The fake clock: Date.now() is the real time plus an offset, the engine's timers are a queue the control port fires in order (so an hourly schedule advanced by 2 h
// claims TWO slots, never one collapsed slot), and the claim passes the fake `now` to the database. No browser request is needed for a run to fire: the control
// port is the test's hand on the clock, not a user request.
//
// Control port (127.0.0.1 only):  POST /advance {ms}   GET /state   GET /ready
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { startFakeGateway } from '../../scripts/fake-gateway.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, '..', '..')
const env = process.env
const need = (k) => {
  if (!env[k]) throw new Error(`${k} is required`)
  return env[k]
}
const APP_PORT = Number(need('JOURNEY_PORT'))
const CTL_PORT = Number(need('JOURNEY_CTL_PORT'))
const STUB_PORT = Number(need('JOURNEY_STUB_PORT'))
const PG_PORT = Number(need('PGPORT'))
const OWNER = (env.JOURNEY_OWNER || 'ceo@example.com').toLowerCase()
const DB = `journey_${crypto.randomBytes(4).toString('hex')}`
// the app SP of this stack: a PG role of its own (named like the SP's application id) whose PASSWORD is the SP's token, as on Lakebase; dropped with the database
const SP_ID = `${DB}_sp`
const SP_SECRET = crypto.randomBytes(18).toString('base64url')
const SP_TOKEN = `sp-token-${crypto.randomBytes(9).toString('base64url')}`
const PG_HOST = env.PGHOST || '127.0.0.1'
const SUPER = { host: PG_HOST, port: PG_PORT, user: 'ai_prism', password: 'ai_prism', ssl: false }

// ---- the database -----------------------------------------------------------------------------------------------------------------------------------
const adm = new pg.Client({ ...SUPER, database: 'postgres' })
await adm.connect()
await adm.query(`CREATE DATABASE ${DB}`)
await adm.end()
const raw = new pg.Client({ ...SUPER, database: DB })
await raw.connect()
await raw.query('CREATE EXTENSION IF NOT EXISTS vector')
env.PGHOST = PG_HOST
env.PGSSLMODE = 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
delete env.DATABRICKS_APP_NAME
env.NODE_ENV = 'development' // plain-http loopback is refused under production (server/domains/agents/a2aGuard.ts), and npm sets production here
const quiet = { log() {}, warn() {} }
const { migrateUp } = await import('../../server/db/migrate.ts')
const { applyAppGrants } = await import('../../server/db/grants.ts')
await raw.query(`CREATE ROLE "${SP_ID}" LOGIN PASSWORD '${SP_TOKEN}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`)
await migrateUp(raw, { log: quiet })
await applyAppGrants(raw, { role: SP_ID, log: quiet })
// The database's clock is the REAL one (PG cannot be faked) while the process runs on the fake one, and the OAuth state ledger refuses a state that expires more than an hour
// ahead of the DB's now() (0052's insert policy). Only that bound is dropped, in THIS scratch database: the owner check of the policy stays.
await raw.query(`DROP POLICY IF EXISTS aipag_oauth_state_insert ON ai_prism.a2a_oauth_states`)
await raw.query(`CREATE POLICY aipag_oauth_state_insert ON ai_prism.a2a_oauth_states FOR INSERT WITH CHECK ((SELECT NULLIF(current_setting('app.user_email', true), '')) IS NOT NULL)`)
// the admin's switch is on, and this database is marked non-prod (server/domains/schedules/engineGuard.ts) so the engine may start
for (const [k, v] of [['schedules_enabled', true], ['schedules_non_prod', true]]) {
  await raw.query(`INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, JSON.stringify(v)])
}

// The token key ring (the app's own secret scope, §15.20): ONE live key, k1, in a scope the stub below serves. The row records where the key is; the stub holds the value.
const KEY_SCOPE = 'journey-keys'
const KEY_NAME = `schedules_token_key_k1_${crypto.randomBytes(6).toString('hex')}`
const KEY_VALUE_B64 = crypto.randomBytes(32).toString('base64')
await raw.query(`INSERT INTO schedule_token_keys (key_id, backend, store_ref) VALUES ('k1', 'secret_scope', $1) ON CONFLICT (key_id) DO NOTHING`, [`${KEY_SCOPE}/${KEY_NAME}`])

// ---- the platform stub ------------------------------------------------------------------------------------------------------------------------------
const gw = await startFakeGateway({ port: 0 })
gw.mcpServices(true) // the managed web search (and Genie One) of the AI Gateway answer: the first answer of the journey really searches the web
const platform = { spTokens: new Set(), secrets: new Map([[KEY_NAME, KEY_VALUE_B64]]), secretCalls: [], authorizes: [], tokens: [], me: [], rts: new Map(), ats: new Map(), n: 0, sessionStarts: 0 }
const rid = () => crypto.randomBytes(9).toString('base64url')
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const readBody = (req) => new Promise((resolve) => { const b = []; req.on('data', (c) => b.push(c)); req.on('end', () => resolve(Buffer.concat(b))) })

// What the scheduled turn says is the question; the proposal the model makes for "repita a cada hora" is scripted here (the fake gateway reads markers in the LAST
// user message; the user sees only what she typed).
const PROPOSAL_ARGS = Buffer.from(
  JSON.stringify({
    name: 'Preço do bitcoin',
    prompt: 'Qual o preço do bitcoin agora? Devo comprar ou vender?',
    frequency: 'hourly',
    minute: 0,
    tz: 'America/Sao_Paulo',
  })
).toString('base64url')
// §15.5: what the assistant says next to the card
const SAY = Buffer.from('Posso repetir esta pergunta a cada hora e guardar cada resposta para você, mesmo com o AI Prism fechado.').toString('base64url')
function scriptBody(buf) {
  try {
    const b = JSON.parse(buf.toString('utf8'))
    const msgs = b.messages || []
    const lastUserIdx = msgs.map((m) => m?.role).lastIndexOf('user')
    const last = msgs[lastUserIdx]
    if (!last) return buf
    const afterTool = msgs.slice(lastUserIdx + 1).some((m) => m?.role === 'tool') // the model's next round, after a tool answered: the user's message is the same
    const text = typeof last.content === 'string' ? last.content : Array.isArray(last.content) ? last.content.map((p) => p?.text ?? '').join('\n') : ''
    if (env.JOURNEY_DEBUG) fs.appendFileSync(env.JOURNEY_DEBUG, JSON.stringify({ tools: (b.tools || []).map((t) => t.function?.name), n: msgs.length, text: text.slice(0, 120) }) + '\n')
    if (text.trim() === 'Qual o preço do bitcoin agora? Devo comprar ou vender?' && !afterTool && (b.tools || []).some((t) => t.function?.name === 'web_search') && !/\[fake:/.test(text) && !msgs.slice(lastUserIdx + 1).some((m) => m?.role === 'tool')) {
      // the first answer uses web search (the proposal card then says so, §15.5); the managed web search of the fake gateway answers
      const marks = ` [fake:tool:web_search][fake:args:${Buffer.from(JSON.stringify({ query: 'preço do bitcoin agora' })).toString('base64url')}]`
      if (typeof last.content === 'string') last.content += marks
      else last.content.push({ type: 'text', text: marks })
      return Buffer.from(JSON.stringify(b))
    }
    if (/repita a cada hora/i.test(text) && !/\[fake:/.test(text)) {
      const marks = ` [fake:tool:propose_schedule][fake:args:${PROPOSAL_ARGS}][fake:say:${SAY}]`
      if (typeof last.content === 'string') last.content += marks
      else last.content.push({ type: 'text', text: marks })
      return Buffer.from(JSON.stringify(b))
    }
  } catch {}
  return buf
}

const stub = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${STUB_PORT}`)
  if (u.pathname === '/oidc/v1/authorize') {
    // the sign-in the CEO already has: straight back to the app with a code (a real one asks for nothing more, §15.5)
    const q = Object.fromEntries(u.searchParams)
    const code = `code-${rid()}`
    platform.authorizes.push({ scope: q.scope, method: q.code_challenge_method, hasChallenge: !!q.code_challenge, client_id: q.client_id })
    platform.ats.set(code, { kind: 'code', email: OWNER })
    const back = new URL(q.redirect_uri)
    back.searchParams.set('code', code)
    back.searchParams.set('state', q.state)
    res.writeHead(302, { location: back.toString() })
    return res.end()
  }
  if (u.pathname === '/oidc/v1/token' && req.method === 'POST') {
    const f = new URLSearchParams((await readBody(req)).toString('utf8'))
    const grant = f.get('grant_type')
    const rec = { grant, at: Date.now() }
    platform.tokens.push(rec)
    let email = OWNER
    if (grant === 'authorization_code') {
      if (!platform.ats.has(f.get('code') || '')) return json(res, 400, { error: 'invalid_grant' })
      platform.ats.delete(f.get('code'))
    } else if (grant === 'refresh_token') {
      const rt = f.get('refresh_token') || ''
      if (!platform.rts.has(rt)) return json(res, 400, { error: 'invalid_grant', error_description: 'expired' })
      email = platform.rts.get(rt)
      platform.rts.delete(rt) // single use (D-5)
    } else if (grant === 'client_credentials') {
      // the app SP (the database pool and the key store use it); its token is never a user's and never reaches the gateway
      if (f.get('client_id') !== SP_ID || f.get('client_secret') !== SP_SECRET) return json(res, 401, { error: 'invalid_client' })
      platform.spTokens.add(SP_TOKEN)
      return json(res, 200, { access_token: SP_TOKEN, token_type: 'Bearer', expires_in: 3600 })
    } else return json(res, 400, { error: 'unsupported_grant_type' })
    const at = `offline-at-${++platform.n}-${rid()}`
    const rt = `rt-${rid()}`
    platform.rts.set(rt, email)
    platform.ats.set(at, { kind: 'access', email })
    rec.access = at
    return json(res, 200, { access_token: at, refresh_token: rt, token_type: 'Bearer', expires_in: 3600, scope: f.get('scope') || undefined })
  }
  // the workspace secrets API, as the app's own client calls it (server/secretScopes.ts): one scope, owned by the app SP and nobody else
  if (u.pathname.startsWith('/api/2.0/secrets/')) {
    const op = u.pathname.slice('/api/2.0/secrets/'.length)
    const tok = String(req.headers.authorization || '').replace(/^Bearer /, '')
    if (!platform.spTokens.has(tok)) return json(res, 403, { error_code: 'PERMISSION_DENIED' }) // only the app SP's own token
    const body = req.method === 'POST' ? JSON.parse((await readBody(req)).toString('utf8') || '{}') : Object.fromEntries(u.searchParams)
    platform.secretCalls.push(op)
    if (body.scope !== KEY_SCOPE) return json(res, 404, { error_code: 'RESOURCE_DOES_NOT_EXIST' })
    if (op === 'list') return json(res, 200, { secrets: [...platform.secrets.keys()].map((key) => ({ key, last_updated_timestamp: Date.now() })) })
    if (op === 'get') return platform.secrets.has(body.key) ? json(res, 200, { key: body.key, value: platform.secrets.get(body.key) }) : json(res, 404, { error_code: 'RESOURCE_DOES_NOT_EXIST' })
    if (op === 'put') return (platform.secrets.set(body.key, body.bytes_value), json(res, 200, {}))
    if (op === 'delete') return platform.secrets.delete(body.key) ? json(res, 200, {}) : json(res, 404, { error_code: 'RESOURCE_DOES_NOT_EXIST' })
    if (op === 'acls/list') return json(res, 200, { items: [{ principal: SP_ID, permission: 'MANAGE' }] })
    if (op === 'scopes/create') return json(res, 400, { error_code: 'RESOURCE_ALREADY_EXISTS' })
    return json(res, 404, { error_code: 'RESOURCE_DOES_NOT_EXIST' })
  }
  if (u.pathname === '/api/2.0/preview/scim/v2/Me') {
    const tok = String(req.headers.authorization || '').replace(/^Bearer /, '')
    const who = platform.ats.get(tok)
    platform.me.push({ minted: who?.kind === 'access' })
    if (who?.kind === 'access') return json(res, 200, { active: true, userName: who.email, groups: [] })
    // any other token (the user's own session token in the foreground)
    return json(res, 200, { active: true, userName: OWNER, groups: [] })
  }
  // everything else is the AI Gateway fake; the proposal is scripted on its way in
  const body = await readBody(req)
  const out = req.method === 'POST' ? scriptBody(body) : body
  const headers = { ...req.headers, host: `127.0.0.1:${gw.port}`, 'content-length': String(out.length) }
  const up = http.request({ host: '127.0.0.1', port: gw.port, path: req.url, method: req.method, headers }, (r) => {
    res.writeHead(r.statusCode, r.headers)
    r.pipe(res)
  })
  up.on('error', () => res.destroy())
  req.on('aborted', () => up.destroy())
  up.end(out)
})
await new Promise((r) => stub.listen(STUB_PORT, '127.0.0.1', r))

// ---- the app --------------------------------------------------------------------------------------------------------------------------------------
Object.assign(env, {
  PORT: String(APP_PORT),
  DATABRICKS_HOST: `http://127.0.0.1:${STUB_PORT}`,
  A2A_OAUTH_REDIRECT_BASE: `http://127.0.0.1:${APP_PORT}`,
  A2A_ALLOW_INSECURE_LOCAL: '1',
  OAUTH_CONNECTION_CLIENT_ID: 'journey-public-client',
  SCHEDULES_ENABLED: '1',
  SCHEDULES_KEY_STORE: 'secret_scope',
  SCHEDULES_KEY_SCOPE: KEY_SCOPE,
  DATABRICKS_CLIENT_ID: SP_ID, // the app connects as its own role, with the SP's token as the password (trust auth locally), as deployed
  DATABRICKS_CLIENT_SECRET: SP_SECRET,
  AGENTS_ENABLED: '0',
  NODE_TEST_CONTEXT: 'journey', // server/app.ts then starts neither scheduler: this file starts the engine, on the fake clock
  PGDATABASE: DB,
  PGUSER: SP_ID,
  PGPASSWORD: 'ai_prism',
})

// the fake clock: Date.now() = real + offset; new Date() with no argument is left alone
const realNow = Date.now.bind(Date)
let offset = 0
Date.now = () => realNow() + offset
const fakeNow = () => Date.now()
const timers = new Set()
const steps = [] // one per fired timer: the runs it started and the gateway calls (by index) made while they ran
const knownRuns = new Set()
let arms = 0 // how many timers the engine has armed: a tick is done when it has armed the next one
const setTimer = (fn, ms) => {
  arms++
  const t = { at: fakeNow() + ms, fn, unref() {} }
  timers.add(t)
  return t
}
const clearTimer = (t) => timers.delete(t)

// every HTTP request the APP's port receives (the control and stub ports are not counted): a run that fires with no browser must leave this unchanged
let appRequests = 0
const emit = http.Server.prototype.emit
http.Server.prototype.emit = function (ev, ...a) {
  if (ev === 'request' && this.address?.()?.port === APP_PORT) appRequests++
  return emit.call(this, ev, ...a)
}
const { buildApp } = await import('../../server/app.ts')
// app.ts never listens (the one boot path, server/appkit.ts, does): this stack serves the app itself
buildApp().listen(APP_PORT, '127.0.0.1')
const { wireScheduleFire, onScheduleDispatch, scheduleClaimGate, scheduleKeepAlive, scheduleRotation } = await import('../../server/domains/schedules/fireWiring.ts')
const { startScheduleEngine } = await import('../../server/domains/schedules/index.ts')
const { claimScheduleDispatches } = await import('../../server/db/agentScheduler.ts')
wireScheduleFire()
const engine = startScheduleEngine({
  onDispatch: onScheduleDispatch,
  claimGate: scheduleClaimGate,
  keepAlive: scheduleKeepAlive,
  rotation: scheduleRotation,
  now: fakeNow,
  setTimer,
  clearTimer,
  db: { claim: (o) => claimScheduleDispatches({ ...o, now: new Date(fakeNow()) }) },
})

// ---- the control port -----------------------------------------------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Polls a condition (a server-side fact, never a guessed delay) until it holds; fails with `what` after the bound. */
async function until(what, cond, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`)
    await sleep(25)
  }
}
/** Nothing of the schedules is in flight: no dispatch claimed or dispatched but not fired, and no run claimed, dispatched or running. */
async function settle() {
  await until('no run or dispatch in flight', async () => {
    const r = await raw.query(`SELECT (SELECT count(*) FROM schedule_runs WHERE status IN ('claimed','dispatched','running'))::int AS runs, (SELECT count(*) FROM schedule_dispatches WHERE status IN ('claimed','dispatched'))::int AS dispatches`)
    return r.rows[0].runs === 0 && r.rows[0].dispatches === 0
  })
}
async function advance(ms, fire = true) {
  const target = fakeNow() + ms
  if (!fire) {
    offset += ms // the clock only: due timers wait for the next advance
    return
  }
  for (let guard = 0; guard < 500; guard++) {
    const due = [...timers].filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0]
    if (!due) break
    timers.delete(due)
    if (due.at > fakeNow()) offset += due.at - fakeNow()
    const armedBefore = arms
    const gwFrom = gw.requests.length
    due.fn()
    // the engine's wake -> claim -> dispatch ends by arming its next timer: that is the "tick done" signal (the dispatch itself runs on after it)
    await until('the engine to finish its tick and re-arm', () => arms > armedBefore)
    await settle() // the claimed runs have fired and finished
    const now = (await raw.query(`SELECT id::text, status, session_id::text AS session_id FROM schedule_runs`)).rows.filter((r) => !knownRuns.has(r.id))
    for (const r of now) knownRuns.add(r.id)
    steps.push({ runIds: now.map((r) => r.id), statuses: now.map((r) => r.status), gwFrom, gwTo: gw.requests.length })
    // the finish re-arms nothing by itself, but the next due slot is in the queue as soon as the tick armed it: no further wait is needed
  }
  if (target > fakeNow()) offset += target - fakeNow()
}
async function state() {
  const runs = (await raw.query(`SELECT r.id::text, r.status, r.error_code, r.slot_at, r.session_id::text AS session_id, r.dispatch_id::text FROM schedule_runs r ORDER BY r.slot_at, r.claimed_at`)).rows
  const schedules = (await raw.query(`SELECT id::text, status, disabled_reason, next_run_at, tools FROM schedules ORDER BY id`)).rows
  const grants = (await raw.query(`SELECT owner_email, state, session_expires_at FROM schedule_grants`)).rows
  const gwCalls = gw.requests.map((r) => ({ method: r.method, path: r.path, auth: r.authorization, user: lastUser(r.body), rpc: r.body?.method ?? null, tool: r.body?.params?.name ?? null }))
  return { now: fakeNow(), offset, runs, schedules, grants, gwCalls, steps, appRequests, tokens: platform.tokens, spTokens: [...platform.spTokens], authorizes: platform.authorizes, mintedAccessTokens: [...platform.tokens.map((t) => t.access).filter(Boolean)], timers: timers.size }
}
function lastUser(body) {
  try {
    const m = [...(body?.messages || [])].reverse().find((x) => x.role === 'user')
    return typeof m?.content === 'string' ? m.content.slice(0, 200) : null
  } catch { return null }
}
const ctl = http.createServer(async (req, res) => {
  try {
    if (req.url === '/ready') return json(res, 200, { ok: true, engine: !!engine })
    if (req.url === '/state') return json(res, 200, await state())
    if (req.url === '/advance' && req.method === 'POST') {
      const { ms, fire } = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      await advance(Number(ms), fire !== false)
      return json(res, 200, await state())
    }
    return json(res, 404, {})
  } catch (e) {
    return json(res, 500, { error: String(e?.message || e).slice(0, 200) })
  }
})
await new Promise((r) => ctl.listen(CTL_PORT, '127.0.0.1', r))
process.stdout.write(`journey stack ready app=${APP_PORT} ctl=${CTL_PORT}\n`)

const shutdown = async () => {
  await new Promise((r) => ctl.close(r))
  await engine?.stop().catch(() => {})
  await raw.end().catch(() => {})
  const a = new pg.Client({ ...SUPER, database: 'postgres' })
  await a.connect().catch(() => {})
  await a.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {})
  await a.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {})
  await a.query(`DROP ROLE IF EXISTS "${SP_ID}"`).catch(() => {})
  await a.end().catch(() => {})
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
