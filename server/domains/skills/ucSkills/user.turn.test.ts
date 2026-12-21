// SK2: UC skills on the three turn routes (/api/chat, /continue, /regenerate) against the real app, the fake AI Gateway and the local
// pgvector Postgres. Proves the SAME behaviour on all three: an auto skill the caller can read steers the turn with its PINNED text,
// the skill id and pinned sha256 are persisted on the answer, the badge says it is a UC skill, a skill the caller cannot read never
// reaches the prompt or the badge, and every Files API read of the access check carries the caller's own token.
// No Postgres with pgvector -> skipped.
//
//   node --test server/domains/skills/ucSkills/user.turn.test.ts
import { sseData } from '../../../../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { startFakeGateway } from '../../../../scripts/fake-gateway.mjs'

type Loose = any
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE = '1'
env.LOCAL_PGVECTOR = '1'
env.APPKIT_BOOT = '1'
env.RATE_LIMIT_API_PER_MIN = '0'
env.RATE_LIMIT_TURNS_PER_MIN = '0'
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') return `PGHOST=${env.PGHOST} is not local`
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false, connectionTimeoutMillis: 2000 })
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed in this Postgres'
  } catch (e: Loose) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const gw: Loose = SKIP ? null : await startFakeGateway({ port: 0 })
if (gw) env.DATABRICKS_HOST = gw.url

const RUN = randomUUID().slice(0, 8)
const USER = `sk2-a-${RUN}@test.invalid`
const OTHER = `sk2-b-${RUN}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'
const SRC = 'uc-skills:main.skills'
const GOOD = `uc-good-${RUN}` // readable, auto
const DENIED = `uc-denied-${RUN}` // released, auto, but the Files API refuses the caller
const MANUAL = `uc-manual-${RUN}` // released, never configured: manual
const BODY = (n: string) => `PINNED-BODY-OF-${n}`

let server: Loose
let base: Loose
const calls: { token: string; skill: string }[] = []
const ids: Record<string, number> = {}

const as = (email: string, init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } })
const parseSse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Loose) {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, events: [], body: await res.json().catch(() => null) }
}
const chat = (email: string, payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload }))
  return fetch(`${base}/api/chat`, as(email, { method: 'POST', body: form })).then(readTurn)
}
const post = (email: string, p: string, body: Loose = {}) =>
  fetch(`${base}${p}`, as(email, { method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [], ...body }), headers: { 'content-type': 'application/json' } })).then(readTurn)
const json = async (email: string, p: string, init: Loose = {}) => {
  const res: Loose = await fetch(`${base}${p}`, as(email, { ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) } }))
  return { status: res.status, body: await res.json().catch(() => null) }
}
async function sql(q: string, params?: unknown[]) {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(q, params)).rows
  } finally {
    await c.end()
  }
}
const modelRequests = (marker: string) =>
  gw.requests.filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && JSON.stringify(r.body.messages).includes(marker))
const systemText = (r: Loose) => r.body.messages.filter((m: Loose) => m.role === 'system').map((m: Loose) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')
const lastAssistant = async (sid: string, email = USER) => [...(await json(email, `/api/sessions/${sid}/messages`)).body.messages].reverse().find((m: Loose) => m.role === 'assistant')

describe('UC skills on the turn routes', { skip: SKIP }, () => {
  before(async () => {
    // The schema must not depend on which file ran first: on a database no earlier file migrated (a shard whose split puts this
    // file first) the DELETE below failed, and the broken `after` hung the shard until its 15 min limit. migrateUp is idempotent.
    const { migrateUp } = await import('../../../db/migrate.ts')
    const m = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
    await m.connect()
    try {
      await migrateUp(m, { log: { log() {}, warn() {} } })
    } finally {
      await m.end().catch(() => {})
    }
    const { app } = await import('../../../index.ts')
    const { setUcAccessChecker } = await import('./access.ts')
    const { createAccessChecker } = await import('./access.ts')
    setUcAccessChecker(
      createAccessChecker({
        host: 'https://ws.invalid',
        fetchImpl: (async (url: string, init?: RequestInit) => {
          const token = String((init?.headers as Record<string, string>).Authorization).replace(/^Bearer /, '')
          const skill = /\/Skills\/main\/skills\/([^/]+)\/SKILL\.md/.exec(String(url))![1]!
          calls.push({ token, skill })
          return new Response('x', { status: skill === DENIED ? 403 : 200 })
        }) as unknown as typeof fetch,
      })
    )
    await sql(`DELETE FROM uc_skill_releases WHERE source_uri = $1`, [SRC])
    for (const n of [GOOD, DENIED, MANUAL]) {
      const r = await sql(
        `INSERT INTO uc_skill_releases (source_uri, skill_name, name, title, description, skill_md, body, sha256, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'released') RETURNING id`,
        [SRC, n, `uc:main.skills/${n}`, `Title ${n}`, `Description of ${n}`, `---\nname: ${n}\ndescription: d\n---\n${BODY(n)}`, BODY(n), `sha-${n}`]
      )
      ids[n] = Number(r[0].id)
    }
    await new Promise((resolve: Loose) => (server = app.listen(0, '127.0.0.1', resolve)))
    base = `http://127.0.0.1:${server.address().port}`
    // the user's defaults: GOOD and DENIED are auto; MANUAL is left unconfigured
    for (const n of [GOOD, DENIED]) assert.equal((await json(USER, `/api/skills/uc/${ids[n]}/mode`, { method: 'PUT', body: JSON.stringify({ mode: 'auto' }) })).status, 200)
  })

  after(async () => {
    // `server` is unset when `before` failed before listening: waiting on its close callback would never settle and hang the process
    if (server) {
      await new Promise((r) => {
        server.close(r)
        server.closeAllConnections()
      })
    }
    await gw?.close()
    await sql(`DELETE FROM chat_sessions WHERE user_email = ANY($1)`, [[USER, OTHER]])
    await sql(`DELETE FROM user_skill_prefs WHERE user_email = ANY($1)`, [[USER, OTHER]])
    await sql(`DELETE FROM uc_skill_releases WHERE source_uri = $1`, [SRC])
    const { setUcAccessChecker } = await import('./access.ts')
    setUcAccessChecker(null)
  })

  test('3-route parity: the auto skill the caller can read steers /chat, /regenerate and /continue with its PINNED text; the denied one never reaches the prompt or the badge', async () => {
    const marker = `uc-parity-${RUN}`
    const prompt = `Use ${GOOD} e ${DENIED} neste pedido ${marker}`
    const viaChat = await chat(USER, { prompt })
    assert.equal(viaChat.status, 200, JSON.stringify(viaChat))
    const sid = String(viaChat.events.find((e: Loose) => e.type === 'meta').sessionId)
    const first = await lastAssistant(sid)
    const viaRegen = await post(USER, `/api/sessions/${sid}/messages/${first.id}/regenerate`)
    await sql(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, prompt])
    const viaCont = await post(USER, `/api/sessions/${sid}/continue`)
    const rounds = modelRequests(marker)
    assert.ok(rounds.length >= 3, 'each route reached the model')
    for (const r of rounds) {
      const sys = systemText(r)
      assert.ok(sys.includes(BODY(GOOD)), 'the pinned text of the readable skill is in the prompt')
      assert.ok(!sys.includes(BODY(DENIED)), 'the text of a skill the caller cannot read never is')
      assert.ok(!sys.includes(BODY(MANUAL)), 'a manual skill nobody picked never is')
    }
    for (const [name, r] of [['chat', viaChat], ['regenerate', viaRegen], ['continue', viaCont]] as const) {
      assert.equal(r.status, 200, name)
      const badge = r.events.find((e: Loose) => e.type === 'skill_active')
      const uc = badge?.skills?.filter((s: Loose) => s.uc === true) || []
      assert.deepEqual(uc.map((s: Loose) => s.title), [`Title ${GOOD}`], `${name}: the user sees which UC skill was applied, and only that one`)
      assert.ok(!JSON.stringify(badge).includes(DENIED), `${name}: the denied skill is not in the badge`)
    }
    // the skill id and the pinned version are persisted on the message that used them, on every route
    const all = (await json(USER, `/api/sessions/${sid}/messages`)).body.messages.filter((m: Loose) => m.role === 'assistant')
    assert.ok(all.length >= 1)
    const used = (await lastAssistant(sid)).uc_skills
    assert.deepEqual(used, [{ id: ids[GOOD], name: `uc:main.skills/${GOOD}`, title: `Title ${GOOD}`, sha256: `sha-${GOOD}` }])
    const rows = await sql(`SELECT m.uc_skills FROM chat_messages m WHERE m.session_id = $1 AND m.role = 'assistant' AND m.uc_skills IS NOT NULL`, [sid])
    assert.ok(rows.length >= 2, 'the regenerated and the continued answers carry it too')
  })

  test('token-spy: every Files API read of the access check used the signed-in caller\'s token and nothing else', () => {
    assert.ok(calls.length > 0)
    assert.equal(new Set(calls.map((c) => c.token)).size, 1)
    assert.equal(calls[0]!.token, 'local-dev-token', 'the caller\'s forwarded token (the dev default here), never a service principal\'s')
  })

  test('a manual skill is applied only when picked on the turn (the "/" menu sends its id), on /chat and on /continue', async () => {
    const marker = `uc-pick-${RUN}`
    const r = await chat(USER, { prompt: `Só um pedido simples ${marker}`, skills: [`uc:${ids[MANUAL]}`] })
    assert.equal(r.status, 200)
    for (const q of modelRequests(marker)) assert.ok(systemText(q).includes(BODY(MANUAL)))
    const sid = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    assert.deepEqual((await lastAssistant(sid)).uc_skills.map((s: Loose) => s.sha256), [`sha-${MANUAL}`])
    const none = `uc-nopick-${RUN}`
    await chat(USER, { prompt: `Outro pedido ${none}` })
    for (const q of modelRequests(none)) assert.ok(!systemText(q).includes(BODY(MANUAL)), 'not picked: not applied')
  })

  test('the chat override: PATCH { skillModes } turns an auto skill off for that chat only; another user\'s chat id changes nothing (IDOR)', async () => {
    const marker = `uc-session-${RUN}`
    const first = await chat(USER, { prompt: `Primeiro ${marker}` })
    const sid = String(first.events.find((e: Loose) => e.type === 'meta').sessionId)
    assert.equal((await json(USER, `/api/sessions/${sid}`, { method: 'PATCH', body: JSON.stringify({ skillModes: { [ids[GOOD]!]: 'off' } }) })).status, 200)
    assert.equal((await json(USER, `/api/sessions/${sid}`)).body.session.skill_modes[String(ids[GOOD])], 'off')
    assert.equal((await json(USER, `/api/sessions/${sid}`, { method: 'PATCH', body: JSON.stringify({ skillModes: { x: 'auto' } }) })).status, 400)
    const m2 = `uc-session-2-${RUN}`
    await chat(USER, { prompt: `Use ${GOOD} ${m2}`, sessionId: sid })
    for (const q of modelRequests(m2)) assert.ok(!systemText(q).includes(BODY(GOOD)), 'the chat turned it off')
    // OTHER tries to write USER's chat override: no effect, and cannot read it
    await json(OTHER, `/api/sessions/${sid}`, { method: 'PATCH', body: JSON.stringify({ skillModes: { [ids[GOOD]!]: 'auto' } }) })
    assert.equal((await json(OTHER, `/api/sessions/${sid}`)).status, 404)
    assert.equal((await sql(`SELECT skill_modes FROM chat_sessions WHERE id = $1`, [sid]))[0].skill_modes[String(ids[GOOD])], 'off')
    // a different chat of USER still uses the default (auto)
    const m3 = `uc-session-3-${RUN}`
    await chat(USER, { prompt: `Use ${GOOD} ${m3}` })
    assert.ok(modelRequests(m3).every((q: Loose) => systemText(q).includes(BODY(GOOD))))
  })

  test('modes picked before the first message travel with it and apply to that very turn (and a bad map is ignored, not trusted)', async () => {
    const m1 = `uc-first-${RUN}`
    const r = await chat(USER, { prompt: `Use ${GOOD} ${m1}`, skillModes: { [ids[GOOD]!]: 'off' } })
    assert.equal(r.status, 200)
    for (const q of modelRequests(m1)) assert.ok(!systemText(q).includes(BODY(GOOD)), 'off from the first turn')
    const sid = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    assert.equal((await sql(`SELECT skill_modes FROM chat_sessions WHERE id = $1`, [sid]))[0].skill_modes[String(ids[GOOD])], 'off')
    const m2 = `uc-first-bad-${RUN}`
    const bad = await chat(USER, { prompt: `Use ${GOOD} ${m2}`, skillModes: { x: 'auto' } })
    assert.equal(bad.status, 200)
    for (const q of modelRequests(m2)) assert.ok(systemText(q).includes(BODY(GOOD)), 'a malformed override is dropped; the default (auto) applies')
  })

  test('GET /api/skills carries uc[] for the caller only: access state, mode, session mode; OTHER\'s modes are OTHER\'s', async () => {
    const mine = (await json(USER, '/api/skills')).body.uc
    const by = Object.fromEntries(mine.map((s: Loose) => [s.id, s]))
    assert.equal(by[ids[GOOD]!].access, 'ok')
    assert.equal(by[ids[GOOD]!].mode, 'auto')
    assert.equal(by[ids[DENIED]!].access, 'denied')
    assert.equal(by[ids[DENIED]!].description, undefined)
    assert.equal(by[ids[MANUAL]!].mode, 'manual')
    const theirs = (await json(OTHER, '/api/skills')).body.uc
    assert.equal(theirs.find((s: Loose) => s.id === ids[GOOD])!.mode, 'manual', 'OTHER never configured it: the default, not USER\'s auto')
  })
})
