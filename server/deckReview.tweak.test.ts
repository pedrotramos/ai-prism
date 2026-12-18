// The visual review on the studio's AI edit (T7, design-slides §4.5): POST /api/decks/:id/tweak reviews the slide(s) it just rewrote under the deck's lease,
// in preview and in commit. Proven against a real Postgres and the real app, with a stub render host and the fake gateway behind a thin proxy:
//   - the lease phase is `reviewing` while the review runs: a manual save meanwhile is 409 deck_busy {phase: 'reviewing'}
//   - the commit writes exactly ONE version (the review's fixes add none) and records meta.review (counts only, sealed)
//   - a preview writes nothing, and answers with the reviewed slide
//   - the fix and vision calls are ledgered as kind `deck_review`
//   - DECK_VISUAL_REVIEW=off is the T6 tweak: no host call, no review key
// Scratch database on the local test server. No Postgres with pgvector → skipped.
//   node --test server/deckReview.tweak.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const MIGRATIONS = path.join(HERE, 'migrations')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../tests/helpers/requirePgPort.mjs'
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

const SUPERUSER = env.PGUSER
const ADMIN_DB = env.PGDATABASE
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const who = (n: string) => `n6-${n}-${stamp}@test.invalid`
const A = who('a')
const B = who('b')

function opts(database: string | undefined, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST!) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${(e as { code?: string; message?: string }).code || (e as Error).message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {}, debug() {} } // debug: the migrate logger type requires it

const createdDbs: string[] = []
const tmpDirs: string[] = []
async function superuser(sql: string, params: unknown[] = [], database: string | undefined = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

async function scratch({ to }: { to?: number } = {}) {
  const name = `n6_db_${stamp}_${createdDbs.length + 1}`
  await superuser(`CREATE DATABASE ${name}`)
  createdDbs.push(name)
  const c = new pg.Client(opts(name))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('./db/migrate.ts')
    const { applyAppGrants } = await import('./db/grants.ts')
    let dir: string | undefined
    if (to) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'n6-mig-'))
      for (const f of fs.readdirSync(MIGRATIONS)) if (Number.parseInt(f, 10) <= to) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f))
      tmpDirs.push(dir)
    }
    await migrateUp(c, { log: quiet, ...(dir ? { dir } : {}) })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet } as any) // any: the JS option bag is typed only from its destructure defaults
  } finally {
    await c.end().catch(() => {})
  }
  return name
}

interface TweakBarrier {
  seen: number
  released: Promise<unknown>
  releaseBoth: () => void
  onArrival?: (n: number) => void
  waitForArrival?: (n: number) => Promise<unknown>
}
let DB: string
let raw: pg.Client
let server: http.Server | undefined
let base: string
let gw: { url: string; requests: any[]; close: () => Promise<void> } // any-shaped fake gateway (scripts/fake-gateway.mjs is untyped JS)
let proxy: http.Server
const modelCalls: string[] = [] // 'tweak' | 'fix' | 'vision': what reached the gateway
let hostHold: Promise<unknown> | null = null // parks the stub host's render until released
const renders: string[] = []

if (!SKIP) {
  DB = await scratch()
  raw = new pg.Client(opts(DB))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DB
  env.PGUSER = APP_ROLE
  const { startFakeGateway } = await import('../scripts/fake-gateway.mjs')
  gw = await startFakeGateway({ port: 0 })
  // a thin front for the fake gateway: the AI edit prompt ("… <section> novo:") gets a real
  // <section> back, everything else is forwarded untouched
  proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      const buf = Buffer.concat(chunks)
      let tweak = false
      let model = ''
      try {
        const body = JSON.parse(buf.toString('utf8') || '{}')
        model = body.model || ''
        const msgs = body.messages || []
        const last = [...msgs].reverse().find((m: { role?: string }) => m?.role === 'user')
        const text = typeof last?.content === 'string' ? last.content : JSON.stringify(last?.content || '')
        tweak = /<section> novo:/.test(text)
      } catch {}
      const sysText = (() => {
        try {
          const m = JSON.parse(buf.toString('utf8') || '{}').messages || []
          const s = m.find((x: { role?: string }) => x?.role === 'system')
          return typeof s?.content === 'string' ? s.content : JSON.stringify(s?.content || '')
        } catch {
          return ''
        }
      })()
      const reply = (text: string) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 } }))
      }
      if (/corrige problemas VISUAIS/.test(sysText)) {
        modelCalls.push('fix')
        return reply('<section class="slide" data-fixed="1"><h2>Tweaked</h2></section>')
      }
      if (/ASPECTO VISUAL/.test(sysText)) {
        modelCalls.push('vision')
        return reply('{"issues":[]}')
      }
      if (tweak) {
        modelCalls.push('tweak')
        return reply('<section class="slide"><h2>Tweaked</h2></section>')
      }
      const up = http.request(gw!.url + req.url, { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode!, r.headers)
        r.pipe(res)
      })
      up.on('error', () => res.destroy())
      up.end(buf)
    })
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
  env.DATABRICKS_HOST = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
}
const { app: expressApp } = await import('./index.js')
const { logger } = await import('./log.ts')
if (!SKIP) {
  await new Promise<void>((resolve) => {
    server = expressApp.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

after(async () => {
  if (server) {
    await new Promise<void>((r) => {
      server!.close(() => r())
      server!.closeAllConnections()
    })
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
  await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()))
  await gw?.close()
  await raw?.end().catch(() => {})
  if (SKIP) return
  for (const name of createdDbs) {
    await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [name]).catch(() => {})
    await superuser(`DROP DATABASE IF EXISTS ${name}`).catch(() => {})
  }
})

const q = async (sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows

async function call(method: string, p: string, email: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: { method: string; headers: Record<string, string>; body?: string } = { method, headers: { 'x-forwarded-email': email, ...headers } }
  if (body !== undefined) {
    init.body = JSON.stringify(body)
    init.headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${base}${p}`, init)
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, body: json, text }
}

const sec = (t: string) => `<section class="slide"><h2>${t}</h2></section>`
async function newDeck(owner = A, slides: string[] = [sec('v1')]) {
  const s = (await q(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'n6', 'm') RETURNING id`, [owner]))[0].id
  return String(
    (await q(`INSERT INTO chat_decks (session_id, user_email, title, slides, meta) VALUES ($1, $2, 'Deck', $3::jsonb, '{"format":"html"}'::jsonb) RETURNING id`, [s, owner, JSON.stringify(slides)]))[0].id
  )
}
const dbSlides = async (id: string) => (await q(`SELECT slides, revision FROM chat_decks WHERE id = $1`, [id]))[0]

// ---- the review on the tweak -----------------------------------------------------------------------------------------------------------------------------

const lint = (...rules: string[]) => ({ v: 1, stage: { w: 1280, h: 720 }, findings: rules.map((rule) => ({ rule, severity: 'error', path: 'section>h2', text: 'Tweaked', box: { x: 0, y: 0, w: 9, h: 9 }, detail: {} })), metrics: { textElements: 1, colorDecls: 0, tokenColorDecls: 0, rawColorDecls: 0, foreignFonts: 0, adherence: 1 }, contrastIncomplete: 0, ms: 1, work: 1 })
const stubHost = {
  available: async () => true,
  render: async (html: string) => {
    renders.push(html)
    if (hostHold) await hostHold
    return { lint: html.includes('data-fixed') ? lint() : lint('text_overflow'), png: Buffer.from('PNG'), metrics: { queuedMs: 0, renderMs: 4, requestsBlocked: 0 } }
  },
  close: async () => {},
}
const withReview = async (mode: string | undefined, fn: () => Promise<void>, host: unknown = stubHost, extraEnv: Record<string, string> = {}) => {
  const prev = env.DECK_VISUAL_REVIEW
  const prevExtra = Object.fromEntries(Object.keys(extraEnv).map((k) => [k, env[k]]))
  Object.assign(env, extraEnv)
  if (mode === undefined) delete env.DECK_VISUAL_REVIEW
  else env.DECK_VISUAL_REVIEW = mode
  const { reviewDeps } = await import('./deckReview.ts')
  const prevHost = reviewDeps.getHost
  reviewDeps.getHost = async () => host as never
  try {
    await fn()
  } finally {
    reviewDeps.getHost = prevHost
    for (const [k, v] of Object.entries(prevExtra)) if (v === undefined) delete env[k]
    else env[k] = v
    if (prev === undefined) delete env.DECK_VISUAL_REVIEW
    else env.DECK_VISUAL_REVIEW = prev
  }
}
const versions = async (id: string) => (await q(`SELECT version_no, source, review FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 ORDER BY version_no`, [id])) as Array<{ version_no: number; source: string; review: string | null }>
const metaOf = async (id: string) => (await q(`SELECT meta, revision FROM chat_decks WHERE id = $1`, [id]))[0]
const settle = async (fn: () => Promise<boolean>, ms = 5000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

test('commit: the tweaked slide is reviewed and fixed; exactly ONE version is written and meta.review records the counts', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    modelCalls.length = 0
    renders.length = 0
    const id = await newDeck(A, [sec('v1'), sec('other')])
    const before = (await versions(id)).length
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
    assert.equal(r.status, 200, r.text)
    assert.match(JSON.stringify(r.body.deck.slides[0]), /data-fixed/, 'the fixed slide is the one that is stored and returned')
    assert.ok(!JSON.stringify(r.body.deck.slides[1]).includes('data-fixed'), 'the other slide is not touched')
    assert.deepEqual(modelCalls.filter((c) => c !== 'vision'), ['tweak', 'fix'])
    assert.equal(renders.length >= 2, true, 'rendered before and after the fix')
    const vs = await versions(id)
    assert.equal(vs.length - before, 1, 'the review fixes add no version: the tweak is one version')
    const row = await metaOf(id)
    assert.equal(row.revision, 2)
    assert.equal(row.meta.review.checked, 1)
    assert.equal(row.meta.review.fixed, 1)
    assert.equal(row.meta.review.mode, 'lint')
    assert.deepEqual(Object.keys(row.meta.review).sort(), ['checked', 'fixed', 'issues', 'mode', 'rejected', 'remaining', 'skipped', 'vision', 'visionReasons'], 'counts only: no slide text in the stored summary')
    assert.ok(!JSON.stringify(row.meta.review).includes('Tweaked'))
    assert.equal(r.body.deck.meta?.review?.fixed ?? row.meta.review.fixed, 1)
  })
})

test('the fix call is ledgered as kind deck_review, charged to the deck\'s chat', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const id = await newDeck(A)
    const sessionId = (await q(`SELECT session_id FROM chat_decks WHERE id = $1`, [id]))[0].session_id
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
    assert.equal(r.status, 200, r.text)
    const ok = await settle(async () => ((await q(`SELECT count(*)::int AS n FROM usage_ledger WHERE session_id = $1 AND kind = 'deck_review'`, [sessionId]))[0].n as number) >= 1)
    assert.ok(ok, 'a deck_review row was written')
    assert.equal((await q(`SELECT count(*)::int AS n FROM usage_ledger WHERE session_id = $1 AND kind = 'tweak'`, [sessionId]))[0].n, 1, 'the tweak itself stays kind tweak')
  })
})

test('during the review the deck is `reviewing`: a manual save is 409 deck_busy {phase: reviewing}, and nothing of it lands', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const id = await newDeck(A)
    let release: () => void = () => {}
    hostHold = new Promise<void>((r) => (release = r))
    renders.length = 0
    try {
      const tweak = call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
      assert.ok(await settle(async () => renders.length >= 1), 'the review started')
      const save = await call('PATCH', `/api/decks/${id}`, A, { title: 'Deck', slides: [sec('manual')], baseRevision: 1 })
      assert.equal(save.status, 409)
      assert.equal(save.body.error, 'deck_busy')
      assert.equal(save.body.phase, 'reviewing')
      assert.ok(!JSON.stringify(save.body).includes('Tweaked'), 'the busy body carries no content')
      release()
      const done = await tweak
      assert.equal(done.status, 200, done.text)
    } finally {
      release()
      hostHold = null
    }
    assert.ok(!JSON.stringify((await dbSlides(id)).slides).includes('manual'))
  })
})

test('preview: the reviewed slide is returned, nothing is written, no version is added', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const id = await newDeck(A)
    const before = (await versions(id)).length
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1, preview: true })
    assert.equal(r.status, 200, r.text)
    assert.match(JSON.stringify(r.body.deck.slides[0]), /data-fixed/)
    assert.equal((await versions(id)).length, before)
    const row = await dbSlides(id)
    assert.equal(row.revision, 1)
    assert.match(JSON.stringify(row.slides), /v1/)
  })
})

test('a deck-wide tweak reviews every slide and still writes one version', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const id = await newDeck(A, [sec('a'), sec('b'), sec('c')])
    const before = (await versions(id)).length
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude tudo', baseRevision: 1 })
    assert.equal(r.status, 200, r.text)
    assert.equal((await versions(id)).length - before, 1)
    assert.equal((await metaOf(id)).meta.review.checked, 3)
  })
})

test('DECK_VISUAL_REVIEW=off is the T6 tweak: no host call, no fix or vision call, no review key', { skip: SKIP }, async () => {
  await withReview('off', async () => {
    modelCalls.length = 0
    renders.length = 0
    const id = await newDeck(A)
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
    assert.equal(r.status, 200, r.text)
    assert.equal(renders.length, 0)
    assert.deepEqual(modelCalls, ['tweak'])
    assert.ok(!JSON.stringify(r.body.deck.slides[0]).includes('data-fixed'))
    assert.equal((await metaOf(id)).meta.review, undefined)
    assert.equal((await metaOf(id)).meta.docVersion, undefined, 'the deck keeps the format it had')
  })
})

test('the lease is given back when the review ends, even when it fails: the next edit is not busy', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const id = await newDeck(A)
    const { reviewDeps } = await import('./deckReview.ts')
    const prev = reviewDeps.getHost
    reviewDeps.getHost = async () => ({ ...stubHost, render: async () => { throw new Error('chromium exploded') } }) as never
    try {
      const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
      assert.equal(r.status, 200, 'a review that fails never fails the edit: the slide is delivered as the model wrote it')
      assert.equal((await metaOf(id)).meta.review.skipped, 1)
    } finally {
      reviewDeps.getHost = prev
    }
    const again = await call('PATCH', `/api/decks/${id}`, A, { title: 'Deck', slides: [sec('manual')], baseRevision: 2 })
    assert.equal(again.status, 200, again.text)
  })
})

test('a tweak whose review leaves findings is still written once, and meta.review says `issues` (never a clean pass)', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const { reviewDeps } = await import('./deckReview.ts')
    const prev = reviewDeps.getHost
    reviewDeps.getHost = async () => ({ ...stubHost, render: async () => ({ lint: lint('text_overflow'), png: Buffer.from('PNG'), metrics: { queuedMs: 0, renderMs: 1, requestsBlocked: 0 } }) }) as never
    try {
      const id = await newDeck(A)
      const before = (await versions(id)).length
      const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
      assert.equal(r.status, 200, r.text)
      assert.equal((await versions(id)).length - before, 1)
      const m = (await metaOf(id)).meta.review
      assert.equal(m.issues, 1)
      assert.equal(m.fixed, 0)
      assert.equal(m.remaining.text_overflow >= 1, true)
      assert.equal((await versions(id)).at(-1)?.review, 'incomplete')
    } finally {
      reviewDeps.getHost = prev
    }
  })
})

// ---- T9 QA r2: the check render of a tweak draws charts in the request's language ----------------------------------------------------------------------

test('tweak: the check render gets the request language (Accept-Language): an en request draws 1,000.0, an es one 1000,0, none falls back to pt', { skip: SKIP }, async () => {
  const { resolveSlideCharts } = await import('./slideRender/charts.ts')
  const { encodeChartAttr } = await import('../shared/deckChartPlaceholders.ts')
  const spec = { v: 2, type: 'bar', data: { series: [{ name: 'R', data: [{ label: 'A', value: 1234.5 }, { label: 'B', value: 2345.6 }] }] }, format: { numbers: { decimals: 1 } } }
  const chart = `<section class="slide"><h2>T</h2><figure class="prism-chart" data-size="half" data-prism-chart='${encodeChartAttr(spec)}'></figure></section>`
  const seen: string[] = []
  const host = { ...stubHost, render: async (html: string, o: { locale?: string } = {}) => (seen.push((await resolveSlideCharts(chart, null, { locale: o.locale })).html), stubHost.render(html)) }
  const { reviewDeps } = await import('./deckReview.ts')
  const prevHost = reviewDeps.getHost
  const prev = env.DECK_VISUAL_REVIEW
  env.DECK_VISUAL_REVIEW = 'check'
  reviewDeps.getHost = async () => host as never
  try {
    for (const [header, re] of [['en-US,en;q=0.9', />1,000\.0<\/text>/], ['es', />1000,0<\/text>/], [undefined, />1\.000,0<\/text>/]] as const) {
      seen.length = 0
      const id = await newDeck(A, [sec('v1')])
      const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1, preview: true }, header ? { 'accept-language': header } : {})
      assert.equal(r.status, 200, r.text)
      assert.ok(seen.length >= 1, `${header}: the host was called`)
      assert.match(seen[0]!, re, String(header))
    }
  } finally {
    reviewDeps.getHost = prevHost
    if (prev === undefined) delete env.DECK_VISUAL_REVIEW
    else env.DECK_VISUAL_REVIEW = prev
  }
})


// ---- F4 parity: the Studio's AI edit carries the FITTED slide, like the three turn routes and the tools (design-deck-generation §7 F4) ------------------------------

// a host that fits when it is asked to: it hands back the section with the fit's mark and a clean lint (no model call is needed)
const fitHost = {
  available: async () => true,
  render: async (html: string, o: { fit?: unknown } = {}) => {
    renders.push(html)
    const fits = !!o.fit
    return {
      lint: lint(),
      ...(fits ? { fit: { scale: 0.88, outcome: 'fitted', steps: 3, before: 10, after: 0, patch: [] }, html: html.replace('<section class="slide"', '<section class="slide" data-prism-fit="0.88"').replace('<h2>', '<h2 style="font-size:34px">') } : {}),
      png: Buffer.from('PNG'),
      metrics: { queuedMs: 0, renderMs: 4, requestsBlocked: 0 },
    }
  },
  close: async () => {},
}

test('F4 tweak: the stored and returned slide is the fitted one, summary.fitted is 1, and no fix call was needed', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    modelCalls.length = 0
    const id = await newDeck(A, [sec('v1')])
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
    assert.equal(r.status, 200, r.text)
    assert.match(JSON.stringify(r.body.deck.slides[0]), /data-prism-fit=\\"0\.88\\"/, 'returned fitted')
    assert.match(JSON.stringify(r.body.deck.slides[0]), /font-size:\s*34px/)
    assert.match(JSON.stringify((await dbSlides(id)).slides[0]), /data-prism-fit=\\"0\.88\\"/, 'stored fitted')
    assert.deepEqual(modelCalls.filter((c) => c !== 'vision'), ['tweak'], 'the fit made the slide clean: 0 fix calls')
    const row = await metaOf(id)
    assert.equal(row.meta.review.fitted, 1)
    assert.equal(row.meta.review.fixed, 1)
  }, fitHost)
})

test('F4 tweak: DECK_FIT=off is the tweak as it was (the host is not asked to fit; nothing of the fit is stored)', { skip: SKIP }, async () => {
  await withReview('check', async () => {
    const id = await newDeck(A, [sec('v1')])
    const r = await call('POST', `/api/decks/${id}/tweak`, A, { instruction: 'mude', slideIndex: 0, baseRevision: 1 })
    assert.equal(r.status, 200, r.text)
    assert.ok(!JSON.stringify(r.body.deck.slides[0]).includes('data-prism-fit'))
    const row = await metaOf(id)
    assert.equal('fitted' in row.meta.review, false)
  }, fitHost, { DECK_FIT: 'off' })
})
