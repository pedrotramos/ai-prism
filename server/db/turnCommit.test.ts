// commitTurnAnswer (server/db/turnCommit.ts): the answer of a turn as ONE
// transaction, against a real Postgres, with db.js connected as the non-owner app
// role (scripts/ci/pg-roles.sql) under FORCE ROW LEVEL SECURITY, as in
// server/isolation.test.js. Raw checks run as the superuser of the test server,
// which bypasses RLS; every "nothing written" assertion is paired with a
// positive control (the prompt row, read through the same helper), so a zero is
// never just an invisible row. Without the database the suite is SKIPPED with
// the reason; CI runs --fail-on-skip.
//
//   node --test server/db/turnCommit.test.ts
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

// any: pg rows are untyped
type Row = any

const HERE = path.dirname(fileURLToPath(import.meta.url))
const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../tests/helpers/requirePgPort.mjs'
requirePgPort(env)
env.PGUSER ||= 'ai_prism'
env.PGPASSWORD ||= 'ai_prism'
env.PGDATABASE ||= 'ai_prism'
env.PGSSLMODE ||= 'disable'
env.LOCAL_DEV_MODE ||= '1'
env.LOCAL_PGVECTOR = '1'
// the service-principal pool would route every query through another identity
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
const SUPERUSER = env.PGUSER
const APP_ROLE = env.ISOLATION_APP_ROLE || 'ai_prism_app'
const LOCAL_HOSTS = new Set<string | undefined>(['127.0.0.1', 'localhost', '::1'])

function connectionOptions(user = SUPERUSER) {
  return { host: env.PGHOST, port: Number(env.PGPORT), user, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false, connectionTimeoutMillis: 2000 }
}

async function skipReason() {
  if (!LOCAL_HOSTS.has(env.PGHOST) && env.ISOLATION_TEST_ANY_HOST !== '1') {
    return `PGHOST=${env.PGHOST} is not local (set ISOLATION_TEST_ANY_HOST=1 to use another test database)`
  }
  const c = new pg.Client(connectionOptions())
  try {
    await c.connect()
    const ext = await c.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`)
    return ext.rows.length ? null : 'pgvector is not installed in this Postgres'
  } catch (err) {
    const e = err as Error & { code?: string }
    return `no Postgres at ${env.PGHOST}:${env.PGPORT} (${e.code || e.message}); run npm run local:up`
  } finally {
    await c.end().catch(() => {})
  }
}

const SKIP = (await skipReason()) || false
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
const A = `tc-a-${stamp}@test.invalid`
const B = `tc-b-${stamp}@test.invalid`
const TOKEN = 'token-a'

let raw: pg.Client
let db: typeof import('../db/decks.ts') & typeof import('../db/documents.ts') & typeof import('../db/lifecycle.ts') & typeof import('../db/messages.ts') & typeof import('../db/sessions.ts') & typeof import('../db/spreadsheets.ts')
let commitTurnAnswer: typeof import('./turnCommit.ts').commitTurnAnswer
let spErrorAction: typeof import('./pool.ts').spErrorAction

async function q(sql: string, params: unknown[] = []): Promise<Row[]> {
  return (await raw.query(sql, params)).rows
}

if (!SKIP) {
  raw = new pg.Client(connectionOptions())
  await raw.connect()
  await raw.query('SET search_path TO ai_prism, public')
  const hasRole = await raw.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [APP_ROLE])
  if (!hasRole.rows.length && APP_ROLE === 'ai_prism_app') {
    await raw.query(fs.readFileSync(path.join(HERE, '..', '..', 'scripts', 'ci', 'pg-roles.sql'), 'utf8'))
  }
  const { migrateUp } = await import('./migrate.ts')
  const { applyAppGrants } = await import('./grants.ts')
  await migrateUp(raw, { log: { log() {}, warn() {} } })
  await raw.query('SET search_path TO ai_prism, public')
  await applyAppGrants(raw, { role: APP_ROLE, log: { log() {}, warn() {} } })
  env.PGUSER = APP_ROLE
  db = { ...(await import('../db/decks.ts')), ...(await import('../db/documents.ts')), ...(await import('../db/lifecycle.ts')), ...(await import('../db/messages.ts')), ...(await import('../db/sessions.ts')), ...(await import('../db/spreadsheets.ts')) }
  await db.ensureSchema(A, TOKEN)
  ;({ commitTurnAnswer } = await import('./turnCommit.ts'))
  ;({ spErrorAction } = await import('./pool.ts'))
}

after(async () => {
  if (!raw) return
  await raw.query(`DROP TRIGGER IF EXISTS tc_reject_tool_call ON chat_tool_calls`).catch(() => {})
  await raw.query(`DROP FUNCTION IF EXISTS tc_reject_tool_call()`).catch(() => {})
  await raw.query(`DELETE FROM chat_sessions WHERE user_email = ANY($1)`, [[A, B]])
  await raw.end().catch(() => {})
})

/** A session of A with its prompt (the turn's input, committed before the answer). */
async function sessionWithPrompt(label: string) {
  const sessionId = await db.createSession(A, TOKEN, `tc ${label}`, 'm1', null, [])
  const prompt = await db.addMessage(A, TOKEN, { sessionId, role: 'user', content: `prompt ${label} ${stamp}` })
  return { sessionId, promptId: prompt.id }
}

function answerInput(sessionId: string | number, label: string) {
  return {
    sessionId,
    chartState: { nextId: 3, items: [{ id: 1 }, { id: 2 }] },
    blocks: [
      { type: 'deck-html', title: `deck ${label}`, slides: ['<section>1</section>'], audience: 'x', author: 'y' },
      { type: 'chart', spec: { kind: 'bar' } },
      { type: 'spreadsheet', title: `sheet ${label}`, sheets: [] },
      { type: 'document', title: `doc ${label}`, markdown: '# doc' },
    ],
    message: { content: `answer ${label}`, model: 'm1', promptTokens: 10, completionTokens: 5 },
    toolTrace: [{ id: 'c1', name: `tool-${label}`, args: {}, status: 'ok', result: 'r', durationMs: 3 }],
  }
}

/** Everything a turn's answer could leave in a session, plus the prompt (the positive control). */
async function persisted(sessionId: string | number) {
  const [row] = await q(
    `SELECT (SELECT count(*)::int FROM chat_messages WHERE session_id = $1 AND role = 'user') AS prompts,
            (SELECT count(*)::int FROM chat_messages WHERE session_id = $1 AND role = 'assistant') AS answers,
            (SELECT count(*)::int FROM chat_tool_calls t JOIN chat_messages m ON m.id = t.message_id WHERE m.session_id = $1) AS tool_calls,
            (SELECT count(*)::int FROM chat_decks WHERE session_id = $1) AS decks,
            (SELECT count(*)::int FROM chat_spreadsheets WHERE session_id = $1) AS sheets,
            (SELECT count(*)::int FROM chat_documents WHERE session_id = $1) AS docs,
            (SELECT coalesce((chart_candidates->>'nextId')::int = 3, false) FROM chat_sessions WHERE id = $1) AS charted`,
    [sessionId]
  )
  return row
}

const NOTHING = { prompts: 1, answers: 0, tool_calls: 0, decks: 0, sheets: 0, docs: 0, charted: false }

async function waitFor(fn: () => unknown, { timeoutMs = 5000, stepMs = 20 } = {}) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const v = await fn()
    if (v || Date.now() > end) return v
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

test('commits the whole answer in one go: candidates, artifacts, message, tool trace', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('ok')
  const input = answerInput(sessionId, 'ok')
  const out = await commitTurnAnswer(A, TOKEN, input)
  assert.deepEqual(await persisted(sessionId), { prompts: 1, answers: 1, tool_calls: 1, decks: 1, sheets: 1, docs: 1, charted: true })
  const [deck, chart, sheet, doc] = out.blocks as [Row, Row, Row, Row]
  assert.ok(deck.deckId && sheet.spreadsheetId && doc.documentId, 'artifact ids stamped on the returned blocks')
  assert.equal(chart.deckId, undefined)
  const [stored] = await q(`SELECT blocks, role, variant_group::text AS vg, id::text AS id FROM chat_messages WHERE id = $1`, [out.id])
  assert.equal(stored.role, 'assistant')
  assert.equal(stored.vg, stored.id, 'a new answer is its own variant group')
  assert.deepEqual(stored.blocks, out.blocks, 'the message stores the stamped copy')
  const [m] = await db.listMessages(A, TOKEN, sessionId).then((ms: Row[]) => ms.filter((x: Row) => x.role === 'assistant'))
  assert.equal(m.content, 'answer ok', 'the owner reads the answer through RLS')
  assert.ok(await db.getDeck(A, TOKEN, deck.deckId))
})

test('an already-aborted signal writes nothing and rejects with the signal\'s own reason', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('pre-abort')
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(commitTurnAnswer(A, TOKEN, answerInput(sessionId, 'pre-abort'), { signal: ac.signal }), (e) => e === ac.signal.reason)
  assert.deepEqual(await persisted(sessionId), NOTHING)
})

test('a cancel while the statements wait on a lock rolls back at the pre-COMMIT check (AbortError, unwrapped, not an SP demotion)', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('lock')
  const blocker = new pg.Client(connectionOptions(SUPERUSER))
  await blocker.connect()
  const ac = new AbortController()
  try {
    await blocker.query('SET search_path TO ai_prism, public')
    await blocker.query('BEGIN')
    await blocker.query(`SELECT id FROM chat_sessions WHERE id = $1 FOR UPDATE`, [sessionId])
    const pending = commitTurnAnswer(A, TOKEN, answerInput(sessionId, 'lock'), { signal: ac.signal }).catch((e) => e)
    const waiting = await waitFor(async () =>
      (await q(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE 'UPDATE chat_sessions SET chart_candidates%'`
      ))[0]
    )
    assert.ok(waiting, 'the first statement of the answer is waiting on the lock')
    ac.abort()
    await blocker.query('ROLLBACK')
    const err = await pending
    assert.equal(err, ac.signal.reason, 'the signal\'s own reason, never wrapped')
    assert.equal(err.name, 'AbortError')
    assert.equal(spErrorAction(err), 'throw', 'a cancel never demotes the service principal')
  } finally {
    await blocker.query('ROLLBACK').catch(() => {})
    await blocker.end().catch(() => {})
  }
  assert.deepEqual(await persisted(sessionId), NOTHING)
})

test('a failing later statement (the tool trace, after candidates, artifacts and message) writes nothing', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('fail')
  const input = answerInput(sessionId, 'fail')
  await raw.query(`
    CREATE OR REPLACE FUNCTION tc_reject_tool_call() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.tool_name = 'tool-fail' THEN RAISE EXCEPTION 'tc persistence failure'; END IF;
      RETURN NEW;
    END $$`)
  await raw.query(`DROP TRIGGER IF EXISTS tc_reject_tool_call ON chat_tool_calls`)
  await raw.query(`CREATE TRIGGER tc_reject_tool_call BEFORE INSERT ON chat_tool_calls FOR EACH ROW EXECUTE FUNCTION tc_reject_tool_call()`)
  try {
    await assert.rejects(commitTurnAnswer(A, TOKEN, input), /tc persistence failure/)
  } finally {
    await raw.query(`DROP TRIGGER IF EXISTS tc_reject_tool_call ON chat_tool_calls`)
  }
  assert.deepEqual(await persisted(sessionId), NOTHING)
})

test('pure on its inputs: the same input twice yields two independent complete answers; the caller\'s blocks are untouched', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('pure')
  const input = answerInput(sessionId, 'pure')
  const snapshot = structuredClone(input)
  const one = await commitTurnAnswer(A, TOKEN, input)
  const two = await commitTurnAnswer(A, TOKEN, input)
  assert.deepEqual(input, snapshot, 'the input (blocks included) is never mutated')
  assert.notEqual(one.id, two.id)
  assert.notEqual(one.blocks, two.blocks)
  assert.notEqual(one.blocks[0]!.deckId, two.blocks[0]!.deckId)
  assert.notEqual(one.blocks[2]!.spreadsheetId, two.blocks[2]!.spreadsheetId)
  assert.notEqual(one.blocks[3]!.documentId, two.blocks[3]!.documentId)
  assert.deepEqual(await persisted(sessionId), { prompts: 1, answers: 2, tool_calls: 2, decks: 2, sheets: 2, docs: 2, charted: true })
})

test('CH3: every chart block of the stored message carries chartId c:<messageId>:<n> (n = its index among the message\'s charts); the row and the returned blocks agree', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('chartid')
  const spec = (t: string) => ({ v: 2, type: t, data: { series: [{ name: 's', data: [{ label: 'a', value: 1 }] }] } })
  const input = {
    sessionId,
    blocks: [{ type: 'insight', title: 'x', body: 'y' }, { type: 'chart', v: 2, spec: spec('bar') }, { type: 'table', columns: ['a'], rows: [] }, { type: 'chart', v: 2, spec: spec('line') }] as Array<Record<string, unknown>>,
    message: { content: 'answer {{block:1}} {{block:3}}', model: 'm1' },
  }
  const done = await commitTurnAnswer(A, TOKEN, input)
  const charts = done.blocks.filter((b) => b.type === 'chart')
  assert.deepEqual(charts.map((b) => b.chartId), [`c:${done.id}:0`, `c:${done.id}:1`])
  const [row] = await q(`SELECT blocks FROM chat_messages WHERE id = $1`, [done.id])
  assert.deepEqual(row.blocks, done.blocks, 'what the row stores is what the stream announces')
  assert.equal(input.blocks[1]!.chartId, undefined, 'the caller\'s blocks are untouched')
  assert.equal(row.blocks[0].chartId, undefined, 'other kinds carry no chartId')
})

test('another user\'s session: 404 and nothing written (the ownership predicate of every helper)', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('foreign')
  await assert.rejects(commitTurnAnswer(B, 'token-b', answerInput(sessionId, 'foreign')), (e: unknown) => (e as { status?: number }).status === 404)
  assert.deepEqual(await persisted(sessionId), NOTHING)
})

test('the message is the assistant\'s: another role is refused before any write', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('role')
  const input = { ...answerInput(sessionId, 'role'), message: { role: 'user', content: 'x' } }
  await assert.rejects(commitTurnAnswer(A, TOKEN, input), TypeError)
  assert.deepEqual(await persisted(sessionId), NOTHING)
})

test('N7-10: a spreadsheet block keeps its instructions in the stored spec (and none when it has none)', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('instr')
  const input = {
    sessionId,
    blocks: [
      { type: 'spreadsheet', title: 'with', sheets: [], instructions: ['Preencha a aba Entradas', 'Não edite as fórmulas'] },
      { type: 'spreadsheet', title: 'without', sheets: [] },
    ],
    message: { content: 'answer instr', model: 'm1' },
  }
  const out = await commitTurnAnswer(A, TOKEN, input)
  const [withI, withoutI] = out.blocks as [Row, Row]
  const specOf = async (id: string) => (await q(`SELECT spec FROM chat_spreadsheets WHERE id = $1`, [id]))[0].spec
  assert.deepEqual((await specOf(withI.spreadsheetId)).instructions, ['Preencha a aba Entradas', 'Não edite as fórmulas'])
  assert.equal('instructions' in (await specOf(withoutI.spreadsheetId)), false)
})

test('N7-14: a pending image block gets its chat_images row in the answer transaction, stamped on the stored block', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('img')
  const imgs = async () => q(`SELECT id::text AS id, volume_path, prompt, model FROM chat_images WHERE session_id = $1`, [sessionId])
  const out = await commitTurnAnswer(A, TOKEN, {
    sessionId,
    blocks: [{ type: 'image', pendingImage: { volumePath: '/Volumes/x/n7.png', contentType: 'image/png', prompt: 'a cat', model: 'img-1' }, prompt: 'a cat', caption: 'c' }],
    message: { content: 'answer img', model: 'm1' },
  })
  const rows = await imgs()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].volume_path, '/Volumes/x/n7.png')
  assert.equal(out.blocks[0]!.imageId, rows[0].id)
  assert.equal('pendingImage' in out.blocks[0]!, false, 'the pending insert is not stored')
  const [m] = await q(`SELECT blocks FROM chat_messages WHERE id = $1`, [out.id])
  assert.equal(m.blocks[0].imageId, rows[0].id)
  assert.equal('pendingImage' in m.blocks[0], false)
})

test('N7-14: a cancel before COMMIT leaves no chat_images row', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('img-cancel')
  const ac = new AbortController()
  const input = {
    sessionId,
    blocks: [{ type: 'image', pendingImage: { volumePath: '/Volumes/x/n7c.png', contentType: 'image/png', prompt: 'p', model: 'm' } }],
    message: { content: 'x', model: 'm1' },
  }
  ac.abort()
  await assert.rejects(commitTurnAnswer(A, TOKEN, input, { signal: ac.signal }))
  assert.deepEqual(await q(`SELECT id FROM chat_images WHERE session_id = $1`, [sessionId]), [])
})

test('N7-15: updateSpreadsheet / updateDocument report the new revision, or null once the row is gone', { skip: SKIP }, async () => {
  const { sessionId } = await sessionWithPrompt('gone')
  const out = await commitTurnAnswer(A, TOKEN, {
    sessionId,
    blocks: [{ type: 'spreadsheet', title: 's', sheets: [] }, { type: 'document', title: 'd', markdown: '# d' }],
    message: { content: 'x', model: 'm1' },
  })
  const [sheet, doc] = out.blocks as [Row, Row]
  assert.deepEqual(await db.updateSpreadsheet(A, TOKEN, sheet.spreadsheetId, 's2', {}), { revision: 2 })
  assert.deepEqual(await db.updateDocument(A, TOKEN, doc.documentId, 'd2', '# d2'), { revision: 2 })
  await q(`DELETE FROM chat_spreadsheets WHERE id = $1`, [sheet.spreadsheetId]) // what the sweep's cascade does
  await q(`DELETE FROM chat_documents WHERE id = $1`, [doc.documentId])
  assert.equal(await db.updateSpreadsheet(A, TOKEN, sheet.spreadsheetId, 's3', {}), null)
  assert.equal(await db.updateDocument(A, TOKEN, doc.documentId, 'd3', '# d3'), null)
})

// ---- versioning-v2: a chat edit keeps the artifact's identity (design-versioning.md §4.1) ----------------------------------------------------------

const versionsOf = async (kind: string, id: string) =>
  (await q(`SELECT version_no, source, sealed_at IS NOT NULL AS sealed, review FROM artifact_versions WHERE artifact_kind = $1 AND artifact_id = $2 ORDER BY version_no`, [kind, id])).map((r: Row) => [r.version_no, r.source, r.sealed, r.review])
const headOf = async (table: string, id: string) => (await q(`SELECT version_no, head_dirty, revision, title, tweak_claim, version_phase FROM ${table} WHERE id = $1`, [id]))[0]
async function seedDeck(label: string, owner = A, tok = TOKEN) {
  const sessionId = owner === A ? (await sessionWithPrompt(label)).sessionId : await db.createSession(owner, tok, `tc ${label}`, 'm1', null, [])
  const deckId = await db.createDeck(owner, tok, sessionId, `deck ${label}`, ['<section>v1</section>'], { format: 'html' })
  return { sessionId, deckId: String(deckId) }
}
const editBlock = (type: 'deck-html' | 'spreadsheet' | 'document', id: string, tag: string): Block =>
  type === 'deck-html'
    ? { type, title: `edited ${tag}`, slides: [`<section>${tag}</section>`], audience: 'x', author: 'y', of: { kind: 'deck', id } }
    : type === 'spreadsheet'
      ? { type, title: `edited ${tag}`, sheets: [], of: { kind: 'spreadsheet', id } }
      : { type, title: `edited ${tag}`, markdown: `# ${tag}`, of: { kind: 'document', id } }
type Block = Record<string, any>

test('versioning-v2: a block with `of` UPDATES that artifact (same id, vN+1 chat_edit) instead of inserting a copy; the stored message keeps no `of` and carries the version', { skip: SKIP }, async () => {
  const { sessionId, deckId } = await seedDeck('of-deck')
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'second')], message: { content: 'edit', model: 'm1' } })
  assert.equal(out.blocks[0]!.deckId, deckId, 'the same identity')
  assert.equal(out.blocks[0]!.versionNo, 2)
  assert.equal('of' in out.blocks[0]!, false, 'the server-only `of` is stripped')
  assert.deepEqual(out.versions, [{ kind: 'deck', id: deckId, versionNo: 2, source: 'chat_edit' }])
  assert.equal((await persisted(sessionId)).decks, 1, 'no second artifact (item 19)')
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none'], [2, 'chat_edit', true, 'none']])
  const h = await headOf('chat_decks', deckId)
  assert.equal(h.version_no, 2)
  assert.equal(h.revision, 2)
  assert.equal(h.title, 'edited second')
  const [m] = await q(`SELECT blocks FROM chat_messages WHERE id = $1`, [out.id])
  assert.equal(JSON.stringify(m.blocks).includes('"of"'), false)
  assert.equal(m.blocks[0].deckId, deckId)
  assert.equal(m.blocks[0].versionNo, 2)
  // and a create stamps v1
  const c = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [{ type: 'document', title: 'new', markdown: '# n' }], message: { content: 'c', model: 'm1' } })
  assert.equal(c.blocks[0]!.versionNo, 1)
  assert.deepEqual(c.versions, [{ kind: 'document', id: c.blocks[0]!.documentId, versionNo: 1, source: 'chat_create' }])
})

for (const [type, kind, table, key] of [
  ['spreadsheet', 'spreadsheet', 'chat_spreadsheets', 'spreadsheetId'],
  ['document', 'document', 'chat_documents', 'documentId'],
] as const) {
  test(`versioning-v2: a ${kind} block with \`of\` is vN+1 on the same row`, { skip: SKIP }, async () => {
    const { sessionId } = await sessionWithPrompt(`of-${kind}`)
    const first = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [type === 'document' ? { type, title: 't', markdown: '# t' } : { type, title: 't', sheets: [] }], message: { content: 'a', model: 'm1' } })
    const id = String(first.blocks[0]![key])
    const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock(type, id, 'second')], message: { content: 'b', model: 'm1' } })
    assert.equal(out.blocks[0]![key], id)
    assert.equal(out.blocks[0]!.versionNo, 2)
    assert.deepEqual(await versionsOf(kind, id), [[1, 'chat_create', true, 'none'], [2, 'chat_edit', true, 'none']])
    assert.equal((await q(`SELECT count(*)::int AS n FROM ${table} WHERE session_id = $1`, [sessionId]))[0].n, 1)
  })
}

test('versioning-v2: an unsaved draft is sealed as its own draft_seal version first, then the edit is the next one (nothing is ever lost)', { skip: SKIP }, async () => {
  const { sessionId, deckId } = await seedDeck('draft')
  assert.ok(await db.updateDeckSlides(A, TOKEN, deckId, 'deck draft', ['<section>autosaved</section>'], { format: 'html' })) // autosave: no commit
  assert.equal((await headOf('chat_decks', deckId)).head_dirty, true)
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'chat-edit')], message: { content: 'e', model: 'm1' } })
  assert.equal(out.blocks[0]!.versionNo, 3)
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none'], [2, 'draft_seal', true, 'none'], [3, 'chat_edit', true, 'none']])
  const [seal] = await q(`SELECT content FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 AND version_no = 2`, [deckId])
  assert.deepEqual(seal.content.slides, ['<section>autosaved</section>'], 'the sealed draft is the autosaved content, untouched by the edit')
  assert.equal((await headOf('chat_decks', deckId)).head_dirty, false)
  assert.deepEqual(out.versions, [{ kind: 'deck', id: deckId, versionNo: 3, source: 'chat_edit' }])
})

test('versioning-v2: a legacy row (version_no 0) edited by chat bumps 0 -> 2: v1 legacy plus v2 chat_edit', { skip: SKIP }, async () => {
  const { sessionId, deckId } = await seedDeck('legacy')
  await q(`ALTER TABLE chat_decks DISABLE TRIGGER USER`)
  try {
    await q(`DELETE FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1`, [deckId])
    await q(`UPDATE chat_decks SET version_no = 0 WHERE id = $1`, [deckId])
  } finally {
    await q(`ALTER TABLE chat_decks ENABLE TRIGGER USER`)
  }
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'on-legacy')], message: { content: 'e', model: 'm1' } })
  assert.equal(out.blocks[0]!.versionNo, 2)
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'legacy', true, 'none'], [2, 'chat_edit', true, 'none']])
  const [v1] = await q(`SELECT content FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1 AND version_no = 1`, [deckId])
  assert.deepEqual(v1.content.slides, ['<section>v1</section>'], 'v1 is what the row was before the edit')
})

// ---- round 2 (ruling on PR #248, deltas e-i): an edit that names an artifact lands on it as vN+1 or lands NOWHERE --------------------------------------

async function refusedCase(reasonSetup: () => Promise<{ sessionId: string; id: string; kind: 'deck' | 'document'; table: string }>, reason: string) {
  const { sessionId, id, kind, table } = await reasonSetup()
  const rowsBefore = (await q(`SELECT count(*)::int AS n FROM ${table}`))[0].n
  const headBefore = (await q(`SELECT title, revision, version_no, head_dirty FROM ${table} WHERE id = $1`, [id]))[0]
  const block = kind === 'deck' ? editBlock('deck-html', id, 'must-not-land') : editBlock('document', id, 'must-not-land')
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [block, { type: 'chart', spec: { kind: 'bar' } }], message: { content: 'the model text', model: 'm1' }, lang: 'en' })
  assert.equal(out.refused.length, 1, reason)
  assert.equal(out.refused[0]!.reason, reason)
  assert.equal(out.refused[0]!.id, id)
  assert.deepEqual(out.blocks.map((b) => b.type), ['chart'], `${reason}: the refused block is not stored, an unrelated block is`)
  assert.equal((await q(`SELECT count(*)::int AS n FROM ${table}`))[0].n, rowsBefore, `${reason}: NO new row (item 19)`)
  assert.deepEqual((await q(`SELECT title, revision, version_no, head_dirty FROM ${table} WHERE id = $1`, [id]))[0], headBefore, `${reason}: the head is untouched`)
  assert.ok(out.content.startsWith('the model text'), reason)
  assert.match(out.content, /did not change|not change/i, `${reason}: the notice is in the content`)
  assert.ok(!JSON.stringify(out.blocks).includes('must-not-land'))
  const [m] = await q(`SELECT content, blocks FROM chat_messages WHERE id = $1`, [out.id])
  assert.equal(m.content, out.content, `${reason}: the notice is PERSISTED with the message`)
  assert.ok(!JSON.stringify(m.blocks).includes('must-not-land'))
  return out
}

test('round 2 (QA B1): a turn commit under a FOREIGN live lease refuses the edit as busy {phase, retryAfterMs}: no new row, the head untouched, the notice persisted (inverts the copy fallback)', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const out = await refusedCase(async () => {
    const { sessionId, deckId } = await seedDeck('busy')
    const got = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'generating' })
    assert.ok(got && 'lease' in got)
    return { sessionId, id: deckId, kind: 'deck', table: 'chat_decks' }
  }, 'busy')
  assert.equal(out.refused[0]!.phase, 'generating')
  assert.ok(out.refused[0]!.retryAfterMs! > 100_000 && out.refused[0]!.retryAfterMs! <= 120_000, String(out.refused[0]!.retryAfterMs))
  assert.deepEqual(out.versions, [], 'no version was written')
  assert.equal((await q(`SELECT count(*)::int AS n FROM artifact_versions WHERE artifact_kind = 'deck' AND artifact_id = $1`, [out.refused[0]!.id]))[0].n, 1)
})

test('round 2: the refusal reasons at commit time: gone, other_chat, read_only (each: no row, the head untouched, the notice persisted)', { skip: SKIP }, async () => {
  await refusedCase(async () => ({ sessionId: (await seedDeck('gone')).sessionId, id: '999999999', kind: 'deck', table: 'chat_decks' }), 'gone')
  // a stranger's deck is not even readable: it is "gone" to the caller, never "read-only" (nothing about it is confirmed)
  const theirs = await seedDeck('theirs', B, 'token-b')
  await refusedCase(async () => ({ sessionId: (await seedDeck('mine-for-stranger')).sessionId, id: theirs.deckId, kind: 'deck', table: 'chat_decks' }), 'gone')
  await refusedCase(async () => {
    const mine = await seedDeck('mine-oc')
    const other = await seedDeck('other-chat')
    return { sessionId: mine.sessionId, id: other.deckId, kind: 'deck', table: 'chat_decks' }
  }, 'other_chat')
  // read_only: A may read and post in a project chat but the document is another member's (the author is the only writer, D83)
  const projects = await import('./projects.ts')
  const proj = await projects.createProject(B, 'token-b', { name: `ro-${stamp}` })
  await projects.addMember(B, 'token-b', proj.id, { kind: 'user', principal: A, role: 'owner' })
  const sessionId = String(await db.createSession(B, 'token-b', 'project chat', 'm1', null, [], proj.id))
  const docId = String(await db.createDocument(B, 'token-b', sessionId, 'Theirs', '# theirs'))
  const out = await refusedCase(async () => ({ sessionId, id: docId, kind: 'document', table: 'chat_documents' }), 'read_only')
  assert.equal(out.refused[0]!.title, 'Theirs', 'a readable title is carried for the notice')
})

test('round 2: the notice is localized by `lang` (pt default, en, es), appended INSIDE the commit, and the input is never mutated (the callback may rerun)', { skip: SKIP }, async () => {
  const { sessionId } = await seedDeck('lang')
  const input = { sessionId, blocks: [editBlock('deck-html', '999999999', 'x')], message: { content: 'resposta', model: 'm1' } }
  const snapshot = structuredClone(input)
  const pt = await commitTurnAnswer(A, TOKEN, input)
  assert.deepEqual(input, snapshot)
  assert.match(pt.content, /^resposta\n\n/)
  assert.match(pt.content, /N[ãa]o alterei/)
  const en = await commitTurnAnswer(A, TOKEN, { ...input, lang: 'en' })
  assert.match(en.content, /did not change/i)
  const es = await commitTurnAnswer(A, TOKEN, { ...input, lang: 'es' })
  assert.match(es.content, /No modifiqu[eé]/i)
})

test('round 2: refusals the turn already knows (a refused update_* tool call, a dropped fence) are passed in and get their notice in the same message; a commit-time one is added once', { skip: SKIP }, async () => {
  const { sessionId, deckId } = await seedDeck('prerefused')
  const pre = [{ kind: 'document' as const, id: '55', reason: 'busy' as const, phase: 'reviewing' as const, retryAfterMs: 9000, title: 'Memo' }]
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', '999999999', 'g'), { type: 'chart', spec: {} }], message: { content: 'x', model: 'm1' }, refused: pre, lang: 'en' })
  assert.deepEqual(out.refused.map((r) => [r.kind, r.id, r.reason]), [['document', '55', 'busy'], ['deck', '999999999', 'gone']])
  assert.equal(out.content.split('\n\n').length, 3, 'the text, then one paragraph per refused artifact')
  assert.ok(out.content.includes('Memo'))
  void deckId
})

test('round 2: a draft the user left unsaved is NOT sealed by a refused edit (the draft_seal rolls back with it): head_dirty stays, no version appears', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const { sessionId, deckId } = await seedDeck('draft-refused')
  assert.ok(await db.updateDeckSlides(A, TOKEN, deckId, 'deck draft-refused', ['<section>autosaved</section>'], { format: 'html' })) // autosave: a draft
  const got = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'reviewing' })
  assert.ok(got && 'lease' in got)
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'refused')], message: { content: 'x', model: 'm1' }, lang: 'en' })
  assert.equal(out.refused[0]!.reason, 'busy')
  assert.equal(out.refused[0]!.phase, 'reviewing')
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none']], 'no draft_seal row')
  const h = await headOf('chat_decks', deckId)
  assert.deepEqual([h.version_no, h.head_dirty], [1, true])
  await lease.releaseArtifact(got.lease)
})

test('round 2: with the HOLDER\'s lease the same edit lands as vN+1 on the same id, and the commit CLEARS the lease (R7): a studio save works the moment the commit returns', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const { sessionId, deckId } = await seedDeck('holder')
  const got = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  const held = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'holder')], message: { content: 'y', model: 'm1' }, leases: { get: (k: string, id: string) => (k === 'deck' && id === deckId ? got.lease : null) } })
  assert.equal(held.refused.length, 0)
  assert.equal(held.blocks[0]!.deckId, deckId)
  assert.equal(held.blocks[0]!.versionNo, 2)
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none'], [2, 'chat_edit', true, 'none']], 'sealed, not left open')
  const h = await headOf('chat_decks', deckId)
  assert.deepEqual([h.tweak_claim, h.version_phase], [null, 'idle'], 'the final write cleared the lease and the phase')
  // BEFORE releaseAll: another writer is not blocked by a lease the turn no longer needs
  const manual = await db.updateDeckSlides(A, TOKEN, deckId, 'deck holder', ['<section>manual</section>'], { format: 'html' })
  assert.ok(manual, 'a studio autosave right after the commit')
  // and the safety net stays idempotent and holder-only
  await lease.releaseArtifact(got.lease)
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none'], [2, 'chat_edit', true, 'none']])
})

test('slides T7: the visual-review outcome the lease carries is recorded on the version the commit writes (passed, fixed, incomplete); a lease with none leaves `none`', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  for (const outcome of ['incomplete', 'passed', 'fixed', undefined] as const) {
    const { sessionId, deckId } = await seedDeck(`review-${outcome ?? 'none'}`)
    const got = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'generating' })
    assert.ok(got && 'lease' in got)
    if (outcome) got.lease.review = outcome // what update_deck does when its review ends
    await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'r')], message: { content: 'y', model: 'm1' }, leases: { get: (k: string, id: string) => (k === 'deck' && id === deckId ? got.lease : null) } })
    assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none'], [2, 'chat_edit', true, outcome ?? 'none']], String(outcome))
  }
})

test('slides T7: a review outcome does not leak to another artifact in the same answer transaction', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const { sessionId, deckId: reviewedId } = await seedDeck('review-isolation')
  const unreviewedId = String(await db.createDeck(A, TOKEN, sessionId, 'deck unreviewed', ['<section>v1</section>'], { format: 'html' }))
  const reviewed = await lease.claimArtifact(A, TOKEN, 'deck', reviewedId, { phase: 'generating' })
  const unreviewed = await lease.claimArtifact(A, TOKEN, 'deck', unreviewedId, { phase: 'generating' })
  assert.ok(reviewed && 'lease' in reviewed)
  assert.ok(unreviewed && 'lease' in unreviewed)
  reviewed.lease.review = 'incomplete'
  const leases = { get: (_kind: string, id: string) => id === reviewedId ? reviewed.lease : id === unreviewedId ? unreviewed.lease : null }
  await commitTurnAnswer(A, TOKEN, {
    sessionId,
    blocks: [editBlock('deck-html', reviewedId, 'reviewed'), editBlock('deck-html', unreviewedId, 'unreviewed')],
    message: { content: 'y', model: 'm1' },
    leases,
  })
  assert.deepEqual((await versionsOf('deck', unreviewedId)).map((row: unknown[]) => row[3]), ['none', 'none'])
})

test('slides T7: the review outcome belongs to ONE write — a reviewed deck then a spreadsheet, and an unreviewed deck then a reviewed one, in one answer', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const { sessionId, deckId } = await seedDeck('review-order')
  const made = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [{ type: 'spreadsheet', title: 't', sheets: [] }], message: { content: 'a', model: 'm1' } })
  const sheetId = String(made.blocks[0]!.spreadsheetId)
  const deckLease = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'generating' })
  const sheetLease = await lease.claimArtifact(A, TOKEN, 'spreadsheet', sheetId, { phase: 'generating' })
  assert.ok(deckLease && 'lease' in deckLease && sheetLease && 'lease' in sheetLease)
  deckLease.lease.review = 'incomplete'
  const leases = { get: (k: string, id: string) => (k === 'deck' && id === deckId ? deckLease.lease : k === 'spreadsheet' && id === sheetId ? sheetLease.lease : null) }
  await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'd'), editBlock('spreadsheet', sheetId, 's')], message: { content: 'y', model: 'm1' }, leases })
  assert.equal((await versionsOf('deck', deckId))[1]![3], 'incomplete', 'the reviewed deck keeps its outcome')
  assert.equal((await versionsOf('spreadsheet', sheetId))[1]![3], 'none', 'the spreadsheet after it is unreviewed')

  // the other order: the unreviewed artifact first, the reviewed one second, still gets its own outcome
  const { sessionId: s2, deckId: d2 } = await seedDeck('review-order-2')
  const second = await commitTurnAnswer(A, TOKEN, { sessionId: s2, blocks: [{ type: 'spreadsheet', title: 't2', sheets: [] }], message: { content: 'a', model: 'm1' } })
  const sheet2 = String(second.blocks[0]!.spreadsheetId)
  const dl = await lease.claimArtifact(A, TOKEN, 'deck', d2, { phase: 'generating' })
  const sl = await lease.claimArtifact(A, TOKEN, 'spreadsheet', sheet2, { phase: 'generating' })
  assert.ok(dl && 'lease' in dl && sl && 'lease' in sl)
  sl.lease.review = 'fixed'
  await commitTurnAnswer(A, TOKEN, { sessionId: s2, blocks: [editBlock('deck-html', d2, 'd'), editBlock('spreadsheet', sheet2, 's')], message: { content: 'y', model: 'm1' }, leases: { get: (k: string, id: string) => (k === 'deck' && id === d2 ? dl.lease : k === 'spreadsheet' && id === sheet2 ? sl.lease : null) } })
  assert.equal((await versionsOf('deck', d2))[1]![3], 'none')
  assert.equal((await versionsOf('spreadsheet', sheet2))[1]![3], 'fixed')
})

test('slides T7: every write declares itself with a clean review slate (withLeaseWrite clears app.version_review); the tweak write sets its own outcome and nothing else does', { skip: SKIP }, async () => {
  const { withLeaseWrite } = await import('../domains/artifacts/artifactLease.ts')
  const read = async () => (await raw.query(`SELECT current_setting('app.version_review', true) AS v`)).rows[0].v ?? ''
  await raw.query('BEGIN')
  try {
    await raw.query(`SELECT set_config('app.version_review', 'incomplete', true)`)
    await withLeaseWrite(raw as never, { claim: '00000000-0000-0000-0000-000000000000' }, 'chat_edit')
    assert.equal(await read(), '', 'a previous write\'s outcome is gone')
    await withLeaseWrite(raw as never, null, 'studio_save')
    assert.equal(await read(), '')
  } finally {
    await raw.query('ROLLBACK')
  }
  // the /tweak write: its outcome is recorded on its version, and the next AI write of the same deck (another transaction) starts clean
  const { sessionId, deckId } = await seedDeck('tweak-review')
  for (const [outcome, want] of [['incomplete', 'incomplete'], [undefined, 'none']] as const) {
    const got = await (await import('../domains/artifacts/artifactLease.ts')).claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'reviewing' })
    assert.ok(got && 'lease' in got)
    const saved = await db.updateDeckSlides(A, TOKEN, deckId, 'deck tweak-review', [`<section>${outcome}</section>`], { format: 'html' }, null as never, got.lease.claim as never, outcome ? { review: outcome } : {})
    assert.ok(saved)
    const last = (await versionsOf('deck', deckId)).at(-1)!
    assert.equal(last[3], want, String(outcome))
  }
  void sessionId
})

test('round 2: two blocks revising the same artifact in one answer are two versions with the holder\'s lease (only the LAST write clears it)', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const { sessionId, deckId } = await seedDeck('twice')
  const got = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'one'), editBlock('deck-html', deckId, 'two')], message: { content: 'y', model: 'm1' }, leases: { get: () => got.lease } })
  assert.deepEqual(out.blocks.map((b) => b.versionNo), [2, 3])
  assert.equal(out.refused.length, 0)
  assert.equal((await headOf('chat_decks', deckId)).tweak_claim, null)
  await lease.releaseArtifact(got.lease)
})

test('round 2: a turn that holds a lease that was LOST (cleared or taken over) is refused busy, never a copy', { skip: SKIP }, async () => {
  const lease = await import('../domains/artifacts/artifactLease.ts')
  const { sessionId, deckId } = await seedDeck('lost')
  const got = await lease.claimArtifact(A, TOKEN, 'deck', deckId, { phase: 'generating' })
  assert.ok(got && 'lease' in got)
  await q(`UPDATE chat_decks SET tweak_claim = gen_random_uuid(), tweak_claim_until = now() + interval '90 seconds', version_phase = 'reviewing' WHERE id = $1`, [deckId]) // a successor
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'late')], message: { content: 'y', model: 'm1' }, leases: { get: () => got.lease }, lang: 'en' })
  assert.deepEqual(out.refused.map((r) => [r.reason, r.phase]), [['busy', 'reviewing']])
  assert.equal((await persisted(sessionId)).decks, 1)
  assert.equal((await headOf('chat_decks', deckId)).version_no, 1)
})

test('round 2: a block WITHOUT `of` is still a new artifact (v1): only an edit that names an artifact is refused', { skip: SKIP }, async () => {
  const { sessionId } = await seedDeck('plain')
  const out = await commitTurnAnswer(A, TOKEN, { sessionId, blocks: [{ type: 'document', title: 'fresh', markdown: '# f' }], message: { content: 'y', model: 'm1' } })
  assert.equal(out.refused.length, 0)
  assert.equal(out.blocks[0]!.versionNo, 1)
  assert.equal(out.content, 'y')
})

test('versioning-v2: a cancel before COMMIT rolls the edit back (no version, no change to the head)', { skip: SKIP }, async () => {
  const { sessionId, deckId } = await seedDeck('cancel')
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(commitTurnAnswer(A, TOKEN, { sessionId, blocks: [editBlock('deck-html', deckId, 'never')], message: { content: 'x', model: 'm1' } }, { signal: ac.signal }))
  assert.equal((await headOf('chat_decks', deckId)).version_no, 1)
  assert.deepEqual(await versionsOf('deck', deckId), [[1, 'chat_create', true, 'none']])
})
