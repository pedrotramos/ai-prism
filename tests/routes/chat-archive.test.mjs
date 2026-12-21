// Chat ZIP attachments (B31-2): the /api/chat file loop hands a .zip to the archive pool,
// persists the object-form attachment (bundle manifest), refuses with SSE error codes,
// and answers 429 / 503 / 400 before the stream for quota, busy pool and ARCHIVE_UPLOADS=off.
//
// The real Express app on an ephemeral port, the fake AI Gateway and a scratch database
// (db.js connected as the non-owner app role: row-level security like production).
// No Postgres with pgvector -> skipped (CI runs with --fail-on-skip).
//
//   node --test tests/routes/chat-archive.test.mjs
import { sseData } from '../../shared/sse.ts'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { benignZip, craftZip } from '../helpers/zipcraft.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..', '..')

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../helpers/requirePgPort.mjs'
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
// the archive guard runs in the calling thread (no built worker entry here); small caps make the refusals cheap to build
env.ARCHIVE_IN_PROCESS = '1'
env.ARCHIVE_MAX_BYTES = '6000'
env.ARCHIVE_TEXT_CHARS = '300'
env.ARCHIVE_MAX_IMAGE_TOTAL_BYTES = '80'
env.RATE_LIMIT_ARCHIVES_PER_10MIN = '4'
env.RATE_LIMIT_ARCHIVE_INFLATED_PER_HOUR = String(512 * 1024)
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
const who = (n) => `b312-${n}-${stamp}@test.invalid`
const MODEL = 'databricks-claude-sonnet-5-5'

function opts(database, user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test server)`
  }
  const c = new pg.Client(opts(ADMIN_DB))
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed on this Postgres'
  } catch (e) {
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}
const SKIP = (await skipReason()) || false
const quiet = { log() {}, warn() {}, info() {}, error() {} }
const DBNAME = `b312_db_${stamp}`

async function superuser(sql, params = [], database = ADMIN_DB) {
  const c = new pg.Client(opts(database))
  await c.connect()
  try {
    return await c.query(sql, params)
  } finally {
    await c.end().catch(() => {})
  }
}

let raw, gw, server, base, pool, turnLock

before(async () => {
  if (SKIP) return
  await superuser(`CREATE DATABASE ${DBNAME}`)
  const c = new pg.Client(opts(DBNAME))
  await c.connect()
  try {
    const hasRole = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
    if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
      await c.query(fs.readFileSync(path.join(REPO, 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
    }
    const { migrateUp } = await import('../../server/db/migrate.ts')
    const { applyAppGrants } = await import('../../server/db/grants.ts')
    await migrateUp(c, { log: quiet })
    await applyAppGrants(c, { role: APP_ROLE, log: quiet })
  } finally {
    await c.end().catch(() => {})
  }
  raw = new pg.Client(opts(DBNAME))
  await raw.connect()
  await raw.query(`SET search_path TO ai_prism, public`)
  env.PGDATABASE = DBNAME
  env.PGUSER = APP_ROLE
  const { startFakeGateway } = await import('../../scripts/fake-gateway.mjs')
  gw = await startFakeGateway({ port: 0 })
  env.DATABRICKS_HOST = gw.url
  pool = await import('../../server/db/pool.ts')
  turnLock = (await import('../../server/domains/chat/turnLock.ts')).turnLock
  const { app } = await import('../../server/index.js')
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (server) {
    await new Promise((r) => {
      server.close(r)
      server.closeAllConnections()
    })
  }
  await gw?.close()
  await raw?.end().catch(() => {})
  if (SKIP) return
  await superuser(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [DBNAME]).catch(() => {})
  await superuser(`DROP DATABASE IF EXISTS ${DBNAME}`).catch(() => {})
})


const q = async (sql, params = []) => (await raw.query(sql, params)).rows

/** POST /api/chat as the browser does: multipart `payload` + `files`. Returns status, headers, SSE events or JSON. */
async function chat(email, payload, files = [], extraPayload = {}) {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload, ...extraPayload }))
  for (const f of files) form.append('files', new Blob([new Uint8Array(f.data)], { type: f.type || 'application/octet-stream' }), f.name)
  const res = await fetch(`${base}/api/chat`, { method: 'POST', body: form, headers: { 'x-forwarded-email': email } })
  const text = await res.text()
  const sse = (res.headers.get('content-type') || '').includes('text/event-stream')
  const events = sse
    ? text.split('\n\n').map((f) => sseData(f.trim())).filter((d) => d !== null).map((d) => { try { return JSON.parse(d) } catch { return null } }).filter(Boolean)
    : []
  let body = null
  if (!sse) try { body = JSON.parse(text) } catch {}
  return { status: res.status, headers: res.headers, events, body, text }
}

const zipFile = (data, name = 'proj.zip') => ({ name, data, type: 'application/zip' })
const userRows = (email) => q(`SELECT m.content, m.attachments FROM chat_messages m JOIN chat_sessions s ON s.id = m.session_id WHERE s.user_email = $1 AND m.role = 'user' ORDER BY m.id`, [email])
const sessionCount = async (email) => Number((await q(`SELECT count(*)::int AS n FROM chat_sessions WHERE user_email = $1`, [email]))[0].n)
const errorEvent = (r) => r.events.find((e) => e.type === 'error')

test('a benign zip: blocks in the user row, the object-form attachment persisted, strings untouched', { skip: SKIP }, async () => {
  const user = who('ok')
  const zip = await benignZip({ 'proj/a.md': 'alpha text', 'proj/b.py': 'print(1)', 'proj/data.bin': Buffer.from([0, 1, 2, 3]) })
  const r = await chat(user, { prompt: 'Resuma' }, [zipFile(zip), { name: 'nota.txt', data: Buffer.from('plain note') }])
  assert.equal(r.status, 200, r.text.slice(0, 300))
  assert.ok(!errorEvent(r), JSON.stringify(errorEvent(r)))
  const [row] = await userRows(user)
  assert.match(row.content, /--- ANEXOS ---/)
  assert.match(row.content, /### Arquivo: proj\.zip\/proj\/a\.md\nalpha text/)
  assert.match(row.content, /### Arquivo: proj\.zip\/proj\/b\.py\nprint\(1\)/)
  assert.match(row.content, /### Arquivo: nota\.txt\nplain note/)
  // a file the policy does not read is skipped and named as not read
  assert.match(row.content, /Não lidos \(1\)/)
  assert.match(row.content, /proj\/data\.bin \(Tipo de arquivo sem suporte\)/)
  const att = JSON.parse(row.attachments)
  assert.equal(att.length, 2, 'the zip is ONE attachment')
  assert.equal(att[0].name, 'proj.zip')
  assert.equal(att[0].kind, 'zip')
  assert.equal(att[0].read, 2)
  assert.equal(att[0].skipped, 1)
  assert.deepEqual(att[0].members.map((m) => m.path), ['proj/a.md', 'proj/b.py'])
  assert.deepEqual(att[0].skippedList, [{ path: 'proj/data.bin', reason: 'unsupported_type' }])
  assert.equal(att[1], 'nota.txt', 'a plain file is still a string')
})

test('a folder origin from the payload is recorded as kind folder', { skip: SKIP }, async () => {
  const user = who('folder')
  const zip = await benignZip({ 'a.md': 'x' })
  const r = await chat(user, { prompt: 'Olá' }, [zipFile(zip, 'minha-pasta.zip')], { bundleOrigin: ['folder'] })
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const att = JSON.parse((await userRows(user))[0].attachments)
  assert.equal(att[0].kind, 'folder')
})

test('only plain files: attachments stay a JSON array of names (no migration, no object)', { skip: SKIP }, async () => {
  const user = who('plain')
  const r = await chat(user, { prompt: 'Leia' }, [{ name: 'a.txt', data: Buffer.from('aaa') }, { name: 'b.txt', data: Buffer.from('bbb') }])
  assert.equal(r.status, 200)
  assert.deepEqual(JSON.parse((await userRows(user))[0].attachments), ['a.txt', 'b.txt'])
})

test('the text budget: members past it are named as not read in the context and the manifest', { skip: SKIP }, async () => {
  const user = who('budget')
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`d/m${i}.txt`, 'x'.repeat(120)]))
  const r = await chat(user, { prompt: 'Leia tudo' }, [zipFile(await benignZip(files))])
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const [row] = await userRows(user)
  const att = JSON.parse(row.attachments)[0]
  // 300 characters: m0 and m1 whole (240), m2 cut at the remaining 60, m3 and m4 not read
  assert.equal(att.read, 3)
  assert.equal(att.members[2].truncated, true)
  assert.equal(att.skipped, 2)
  assert.ok(att.skippedList.every((s) => s.reason === 'over_text_budget'))
  assert.match(row.content, /Não lidos \(2\)/)
  assert.match(row.content, /d\/m4\.txt \(Acima do limite de texto desta mensagem\)/)
})

test('a zip counts as one of the 10 attachments: zip + 9 files is accepted', { skip: SKIP }, async () => {
  const user = who('ten')
  const files = [zipFile(await benignZip({ 'a.md': 'x' }))]
  for (let i = 0; i < 9; i++) files.push({ name: `f${i}.txt`, data: Buffer.from(`f${i}`) })
  const r = await chat(user, { prompt: 'Muitos' }, files)
  assert.equal(r.status, 200, r.text.slice(0, 300))
  assert.equal(JSON.parse((await userRows(user))[0].attachments).length, 10)
})

test('each refusal reaches the client as an SSE error with its code, and nothing is persisted', { skip: SKIP }, async () => {
  const cases = [
    ['zip_encrypted', craftZip([{ name: 'a.txt', data: 'x', encrypted: true }])],
    ['zip_unsafe_path', craftZip([{ name: '../../etc/passwd', data: 'x' }])],
    ['zip_unsupported', craftZip([{ name: 'a.txt', data: 'x', method: 12 }])],
    ['zip_invalid', Buffer.from('this is not a zip archive at all')],
    ['zip_empty', await benignZip({ 'pic.png': Buffer.from([1, 2, 3]) })],
    ['zip_too_large', Buffer.alloc(7000, 7)], // ARCHIVE_MAX_BYTES=6000 for this file
  ]
  for (const [code, data] of cases) {
    const user = who(`ref-${code}`)
    const r = await chat(user, { prompt: 'Abra' }, [zipFile(data)])
    assert.equal(r.status, 200, `${code}: ${r.text.slice(0, 200)}`)
    const err = errorEvent(r)
    assert.ok(err, `${code}: an error event`)
    assert.equal(err.code, code)
    assert.equal(r.events.at(-1)?.type, 'done')
    assert.equal(await sessionCount(user), 0, `${code}: no session was created`)
    assert.equal((await userRows(user)).length, 0, `${code}: no user message was written`)
  }
})

test('the archive bucket: past the per-10-min count the answer is 429 zip_rate_limited with Retry-After (before the stream)', { skip: SKIP }, async () => {
  const user = who('rate')
  const zip = await benignZip({ 'a.md': 'x' })
  for (let i = 0; i < 4; i++) assert.equal((await chat(user, { prompt: `n${i}` }, [zipFile(zip)])).status, 200, `archive ${i + 1}`)
  const over = await chat(user, { prompt: 'n5' }, [zipFile(zip)])
  assert.equal(over.status, 429)
  assert.equal(over.body.code, 'zip_rate_limited')
  assert.ok(Number(over.headers.get('retry-after')) >= 1)
  // another user is not affected, and a message without a zip is never charged
  assert.equal((await chat(who('rate-other'), { prompt: 'ok' }, [zipFile(zip)])).status, 200)
  assert.equal((await chat(user, { prompt: 'sem zip' }, [{ name: 'a.txt', data: Buffer.from('a') }])).status, 200)
})

test('a refused zip bomb consumes inflated-byte quota, not only compressed bytes', { skip: SKIP }, async () => {
  const user = who('bomb-quota')
  const bomb = await benignZip({ 'bomb.txt': 'x'.repeat(2 * 1024 * 1024) })
  assert.ok(bomb.length < 512 * 1024, `compressed fixture should fit below byte quota (${bomb.length})`)
  const first = await chat(user, { prompt: 'x' }, [zipFile(bomb)])
  assert.equal(first.status, 200)
  assert.equal(errorEvent(first)?.code, 'zip_bomb')
  const second = await chat(user, { prompt: 'x' }, [zipFile(bomb)])
  assert.equal(second.status, 429)
  assert.equal(second.body.code, 'zip_rate_limited')
})

test('a malformed-after-inflation zip is charged the bytes it inflated: the next attempt is 429 (small upload, 512 KiB/hour)', { skip: SKIP }, async () => {
  const user = who('invalid-quota')
  const bad = craftZip([{ name: 'payload.txt', data: Buffer.alloc(1024 * 1024, 0x78), forgedUncompressedSize: 1024 * 1024 + 1 }])
  assert.ok(bad.length < 6000, `the upload stays under the archive cap (${bad.length})`)
  const first = await chat(user, { prompt: 'x' }, [zipFile(bad)])
  assert.equal(first.status, 200)
  assert.equal(errorEvent(first)?.code, 'zip_invalid')
  const second = await chat(user, { prompt: 'x' }, [zipFile(bad)])
  assert.equal(second.status, 429)
  assert.equal(second.body.code, 'zip_rate_limited')
})

test('one honest bad zip (encrypted) does not lock the user out: the next valid archive is accepted', { skip: SKIP }, async () => {
  const user = who('honest-bad')
  const first = await chat(user, { prompt: 'x' }, [zipFile(craftZip([{ name: 'a.txt', data: 'x', encrypted: true }]))])
  assert.equal(errorEvent(first)?.code, 'zip_encrypted')
  assert.equal((await chat(user, { prompt: 'x' }, [zipFile(await benignZip({ 'a.md': 'x' }))])).status, 200)
})

test('a busy pool answers 503 zip_busy with Retry-After 5 (before the stream)', { skip: SKIP }, async () => {
  const user = who('busy')
  const { ArchiveError } = await import('../../server/domains/chat/archive/zipGuard.ts')
  const { turnDeps } = await import('../../server/domains/chat/turn.ts')
  const real = turnDeps.runExtraction
  turnDeps.runExtraction = async () => { throw new ArchiveError('zip_busy', undefined, { status: 503, retryAfter: 5 }) }
  try {
    const r = await chat(user, { prompt: 'x' }, [zipFile(await benignZip({ 'a.md': 'x' }))])
    assert.equal(r.status, 503)
    assert.equal(r.body.code, 'zip_busy')
    assert.equal(r.headers.get('retry-after'), '5')
    assert.equal(await sessionCount(user), 0)
  } finally {
    turnDeps.runExtraction = real
  }
})

test('ARCHIVE_UPLOADS=off answers a .zip with 400 unsupported_file; plain files still work', { skip: SKIP }, async () => {
  const user = who('off')
  env.ARCHIVE_UPLOADS = 'off'
  try {
    const r = await chat(user, { prompt: 'x' }, [zipFile(await benignZip({ 'a.md': 'x' }))])
    assert.equal(r.status, 400)
    assert.equal(r.body.error, 'unsupported_file')
    assert.equal((await chat(user, { prompt: 'x' }, [{ name: 'a.txt', data: Buffer.from('a') }])).status, 200)
    const models = await (await fetch(`${base}/api/models`, { headers: { 'x-forwarded-email': user } })).json()
    assert.ok(!models.archive_extensions?.length, 'the client is not invited to attach a zip')
  } finally {
    delete env.ARCHIVE_UPLOADS
  }
})

test('/api/models exposes the member policy the UI prefilter mirrors', { skip: SKIP }, async () => {
  const models = await (await fetch(`${base}/api/models`, { headers: { 'x-forwarded-email': who('models') } })).json()
  assert.deepEqual(models.archive_extensions, ['zip'])
  const p = models.archive_policy
  assert.ok(p.member_extensions.includes('pdf') && p.member_extensions.includes('py') && !p.member_extensions.includes('png'))
  assert.ok(p.nested_archive_extensions.includes('zip') && p.nested_archive_extensions.includes('7z'))
  assert.ok(p.ignored_dirs.includes('node_modules'))
  assert.ok(p.hidden_names.includes('__macosx'))
  assert.ok(p.secret_like.extensions.includes('pem') && p.secret_like.prefixes.includes('id_rsa'))
  assert.equal(p.max_files, 50)
  assert.equal(p.max_entries, 1000)
  assert.equal(p.max_bytes, 6000, 'the compressed cap in force (ARCHIVE_MAX_BYTES)')
  assert.equal(p.max_path_chars, 512)
  assert.equal(p.max_depth, 16)
})

test('images nested in a zip reach the model as image parts labeled with their zip path; junk is ignored', async (t) => {
  if (SKIP) return t.skip(SKIP)
  const user = who('nested-img')
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 5)])
  const zip = await benignZip({
    'site/index.html': '<img src="assets/img/logo.png"><img src="assets/deep/a/b/chart.png">',
    'site/assets/img/logo.png': PNG,
    'site/assets/deep/a/b/chart.png': PNG,
    '__MACOSX/site/._index.html': 'junk',
    'site/.DS_Store': Buffer.from([0, 0, 0, 1]),
  })
  const before = gw.requests.length
  const r = await chat(user, { prompt: 'Descreva o site' }, [zipFile(zip, 'site.zip')])
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const sent = gw.requests.slice(before).map((x) => x.body).filter((b) => b && Array.isArray(b.messages))
  const parts = sent.flatMap((b) => b.messages).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  assert.equal(parts.filter((p) => p.type === 'image_url').length, 2, 'both nested PNGs reach the model')
  const labels = parts.filter((p) => p.type === 'text' && /^\[Imagem: /.test(p.text)).map((p) => p.text)
  assert.deepEqual(labels, ['[Imagem: site.zip/site/assets/deep/a/b/chart.png]', '[Imagem: site.zip/site/assets/img/logo.png]'])
  const [row] = await userRows(user)
  assert.match(row.content, /### Imagens de site\.zip/)
  assert.match(row.content, /### Arquivo: site\.zip\/site\/index\.html/)
  const att = JSON.parse(row.attachments)
  assert.equal(att[0].read, 3)
  assert.deepEqual(att[0].images.map((i) => i.path), ['site/assets/deep/a/b/chart.png', 'site/assets/img/logo.png'])
  assert.equal(att[0].skipped, 2, 'the junk is named as not read')
})

test('a renamed non-image does not consume the image budget before a valid image', async (t) => {
  if (SKIP) return t.skip(SKIP)
  const user = who('bad-image-before-good')
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)])
  const zip = await benignZip({ 'a-fake.png': Buffer.alloc(80, 3), 'z-real.png': PNG })
  const before = gw.requests.length
  const r = await chat(user, { prompt: 'Describe the image' }, [zipFile(zip, 'site.zip')])
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const sent = gw.requests.slice(before).map((x) => x.body).filter((b) => b && Array.isArray(b.messages))
  const parts = sent.flatMap((b) => b.messages).flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  assert.equal(parts.filter((p) => p.type === 'image_url').length, 1)
  assert.ok(parts.some((p) => p.type === 'text' && p.text === '[Imagem: site.zip/z-real.png]'))
})

test('ZIP image skip reasons in the model context follow the selected UI language', async (t) => {
  if (SKIP) return t.skip(SKIP)
  const user = who('localized-image-skip')
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)])
  const zip = await benignZip({ 'one.png': PNG, 'two.png': PNG, 'three.png': PNG })
  const r = await chat(user, { prompt: 'Describe the images', responseLang: 'en', uiLang: 'en' }, [zipFile(zip, 'site.zip')])
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const [row] = await userRows(user)
  assert.match(row.content, /Over the image size budget of this ZIP/)
  assert.doesNotMatch(row.content, /image_over_budget/)
})

test('a ZIP image on an explicitly selected non-vision model is not sent as an image part', async (t) => {
  if (SKIP) return t.skip(SKIP)
  const user = who('nonvision-image')
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)])
  const zip = await benignZip({ 'assets/chart.png': PNG })
  const before = gw.requests.length
  const model = 'databricks-glm-5-3'
  const r = await chat(user, { prompt: 'Describe the image', model }, [zipFile(zip, 'site.zip')])
  assert.equal(r.status, 200, r.text.slice(0, 300))
  const sent = gw.requests.slice(before).map((x) => x.body).filter((b) => b && Array.isArray(b.messages))
  const request = sent.find((b) => b.model === model)
  assert.ok(request, `the explicit model request was not observed: ${sent.map((b) => b.model).join(', ')}`)
  const parts = request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
  assert.equal(parts.filter((p) => p.type === 'image_url').length, 0)
})
