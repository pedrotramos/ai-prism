// C3 end to end: a REAL turn through the real Express app (fake AI Gateway, local pgvector Postgres, the tool stubbed
// through turnDeps.invokeTool) that produces an `uncertainty` block and {{unc:id|value}} marks, on all four routes
// (chat, continue, regenerate, headless). It also records the real frames as client/e2e/fixtures/uncertainty-turn.json,
// which the client e2e can replay; the test fails when the committed fixture no longer matches what the server emits.
//
//   node --test server/domains/chat/turnUncertainty.test.ts                       # check
//   UPDATE_UNCERTAINTY_TURN=1 node --test server/domains/chat/turnUncertainty.test.ts   # rewrite the fixture
//
// Without the database these are SKIPPED with the reason; CI runs --fail-on-skip.
import { sseData } from '../../../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import pg from 'pg'
import JSZip from 'jszip'
import { startFakeGateway } from '../../../scripts/fake-gateway.mjs'

type Loose = any

const env = process.env
env.PGHOST ||= '127.0.0.1'
import { requirePgPort } from '../../../tests/helpers/requirePgPort.mjs'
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
delete env.CITATIONS
for (const k of ['DATABRICKS_CLIENT_ID', 'DATABRICKS_CLIENT_SECRET', 'DATABRICKS_APP_NAME', 'DATABRICKS_APP_PORT', 'DATABRICKS_APP_URL', 'WEB_SEARCH_DISABLED', 'WEB_SEARCH_BACKEND', 'WEB_SEARCH_MCP_SERVICE', 'WEB_SEARCH_CONNECTION', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY', 'SEARXNG_URL']) delete env[k]

const FIXTURE = new URL('../../../client/e2e/fixtures/uncertainty-turn.json', import.meta.url)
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

const turn = await import('./turn.ts')
const db = { ...(await import('../../db/messages.ts')), ...(await import('../../db/sessions.ts')) }
const usage = await import('../../usage.ts')
const { withRunIdentity } = await import('../../runIdentity.ts')

const RUN = randomUUID().slice(0, 8)
const USER = `unc-${RUN}@test.invalid`
const SP = 'sp-token-not-a-user'
const MODEL = 'databricks-claude-sonnet-5-5'
const GENIE_REF = { kind: 'genie', spaceId: 'fake-space', title: 'Fake space' }
const realInvokeTool = turn.turnDeps.invokeTool
const realNow = turn.turnDeps.now
const uc = (fullName: string) => ({ kind: 'uc-table', title: fullName.split('.').pop(), fullName, via: 'Genie Agent Fake space', rows: 4 })

// The fake gateway answers with the tool text, so the "answer" is built here. The ISO date is written with a JSON escape
// so the tool result itself never contains it: the only evidence is what the user wrote in the prompt.
const fence = (items: Loose[]) => '```prism-block\n' + JSON.stringify({ type: 'uncertainty', items }).replace('2026-11-30', '2026-1\\u0031-30') + '\n```'
const ITEM = { id: 'u1', label: '0,2 p.p. ainda sem explicação', reason: 'É o resíduo da decomposição; as devoluções de setembro ainda não fecharam.', confidence: 'medium', reviewBy: '2026-11-30', sources: ['S1', 'S9'] }
const ANSWER = `A margem do Sul caiu 3,3 p.p.[[S1]] O resíduo foi de [[?u1|0,2 p.p.]] e o frete pesou.[[S2]]\n\n${fence([ITEM])}\n\nFim.`
const stub = { text: ANSWER }
const WITH_DATE = 'as devoluções fecham em 30 de novembro'

let server: Loose
let base = ''
const as = (init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': USER } })
const parseSse = (text: string) => text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string))
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
const chat = (payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF], ...payload }))
  return fetch(`${base}/api/chat`, as({ method: 'POST', body: form })).then(readTurn)
}
const postTurn = (path: string, body: Loose = {}) =>
  fetch(`${base}${path}`, as({ method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF], ...body }), headers: { 'content-type': 'application/json' } })).then(readTurn)
const chatWithPptx = async (payload: Loose, notes: string) => {
  const zip = new JSZip()
  zip.file('ppt/slides/slide1.xml', '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree></p:spTree></p:cSld></p:sld>')
  zip.file('ppt/notesSlides/notesSlide1.xml', `<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${notes}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`)
  const pptx = await zip.generateAsync({ type: 'nodebuffer' })
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF], ...payload }))
  form.append('files', new Blob([new Uint8Array(pptx)]), 'dates-in-speaker-notes.pptx')
  return fetch(`${base}/api/chat`, as({ method: 'POST', body: form })).then(readTurn)
}
const chatWithImage = async (payload: Loose) => {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [GENIE_REF], ...payload }))
  form.append('files', new Blob([readFileSync(new URL('../../../client/e2e/fixtures/review-date.png', import.meta.url))], { type: 'image/png' }), 'review-date.png')
  return fetch(`${base}/api/chat`, as({ method: 'POST', body: form })).then(readTurn)
}
async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
const messages = async (sid: string): Promise<Loose[]> => ((await (await fetch(`${base}/api/sessions/${sid}/messages`, as())).json()) as Loose).messages ?? []
const lastAssistant = async (sid: string) => [...(await messages(sid))].reverse().find((m) => m.role === 'assistant')!
async function newSession() {
  const r = await chat({ prompt: `Responda apenas com OK. (${RUN})`, enabledTools: [] })
  assert.equal(r.status, 200)
  return String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
}
const appendUserMessage = (sid: string, content: string) => query(`INSERT INTO chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`, [sid, content])
async function headless(prompt: string) {
  const sessionId = String(await db.createSession(USER, SP, `agent · ${RUN}`, MODEL, '', []))
  await db.addMessage(USER, SP, { sessionId, role: 'user', content: prompt, attachments: null })
  await withRunIdentity({ runAs: 'user' }, () =>
    usage.runWithUsageScope({ email: USER, token: SP, kind: 'scheduled', sessionId, tags: { agent_id: '7', agent_run_id: '42' } }, () =>
      turn.runTurnHeadless({ email: USER, token: SP, requestId: `req-${randomUUID().slice(0, 6)}`, sessionId, userText: prompt, opts: { model: MODEL, systemPrompt: 'Você é um agente.', reasoningEffort: null, toolRefs: ['genie-one'], lang: 'en' }, signal: new AbortController().signal }),
    ),
  )
  return sessionId
}
/** the same tool turn on /chat, /regenerate, /continue and headless; returns the persisted answers and the three SSE responses */
async function fourRoutes(prompt: string) {
  const sid = await newSession()
  const viaChat = await chat({ prompt, sessionId: sid })
  const a = await lastAssistant(sid)
  const viaRegen = await postTurn(`/api/sessions/${sid}/messages/${a.id}/regenerate`)
  const b = await lastAssistant(sid)
  await appendUserMessage(sid, prompt)
  const viaCont = await postTurn(`/api/sessions/${sid}/continue`)
  const c = await lastAssistant(sid)
  const d = await lastAssistant(await headless(prompt))
  for (const [n, r] of [['chat', viaChat], ['regenerate', viaRegen], ['continue', viaCont]] as const) assert.equal(r.status, 200, `${n}: ${JSON.stringify(r.body)}`)
  return { events: [viaChat.events, viaRegen.events, viaCont.events] as Loose[][], persisted: [a, b, c, d] as Loose[] }
}
const textOf = (c: Loose) => (typeof c === 'string' ? c : (c || []).map((p: Loose) => p?.text || '').join(''))
const lastUser = (body: Loose) => textOf([...(body?.messages || [])].reverse().find((x: Loose) => x.role === 'user')?.content)
const roundsFor = (marker: string) => gw.requests.filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && lastUser(r.body).includes(marker))
const systemText = (round: Loose): string => round.body.messages.filter((m: Loose) => m.role === 'system').map((m: Loose) => textOf(m.content)).join('\n\n')
const UNC_START = 'Incerteza: marque'

describe('uncertainty turns', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('../../index.ts')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    turn.turnDeps.now = () => new Date('2026-11-29T12:00:00Z')
    turn.turnDeps.invokeTool = (async () => ({ resultText: stub.text, chartCandidates: [], sources: [uc('varejo_prd.vendas.fato_margem_regional'), uc('logistica_prd.frete.custo_pedido_mensal')] })) as never
  })
  after(async () => {
    turn.turnDeps.invokeTool = realInvokeTool
    turn.turnDeps.now = realNow
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [USER]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [USER]).catch(() => {})
  })

  test('chat, regenerate, continue and headless persist the same validated block and canonical {{unc}} mark, with display-numbered sources and the evidenced date', async () => {
    stub.text = ANSWER
    const { events, persisted } = await fourRoutes(`[fake:tool] consulte ${RUN} ${WITH_DATE}`)
    const first = persisted[0]!
    assert.match(first.content, /\{\{cite:1\}\}/)
    assert.match(first.content, /\{\{unc:u1\|0,2 p\.p\.\}\}/)
    assert.doesNotMatch(first.content, /\[\[/)
    assert.match(first.content, /\{\{block:0\}\}/)
    assert.deepEqual(first.blocks.map((b: Loose) => b.type), ['uncertainty'])
    const it = first.blocks[0].items[0]
    assert.deepEqual(it, { id: 'u1', label: ITEM.label, reason: ITEM.reason, confidence: 'medium', reviewBy: '2026-11-30', sources: [1] }, 'S9 dropped, S1 → display number 1, date evidenced by the prompt')
    for (const m of persisted.slice(1)) assert.deepEqual({ content: m.content, blocks: m.blocks }, { content: first.content, blocks: first.blocks }, 'same canonical answer on every route')
    for (const evs of events) {
      const ev = evs.find((e: Loose) => e.type === 'blocks')
      assert.deepEqual(ev.blocks, first.blocks)
      assert.equal(ev.content, first.content)
    }
  })

  test('a date nobody wrote (not in the tool result, the attachments or the user text) is dropped; the item and its mark stay', async () => {
    stub.text = ANSWER
    const { persisted } = await fourRoutes(`[fake:tool] consulte ${RUN} sem prazo`)
    for (const m of persisted) {
      assert.equal(m.blocks[0].items[0].reviewBy, undefined)
      assert.match(m.content, /\{\{unc:u1\|0,2 p\.p\.\}\}/)
    }
  })

  test('a review date present only in attached PPTX speaker notes remains evidenced', async () => {
    const marker = `pptx-notes-${RUN}`
    stub.text = ANSWER
    const r = await chatWithPptx({ prompt: `[fake:tool] ajuste a apresentação anexada ${marker}` }, 'Revisar em 2026-11-30')
    assert.equal(r.status, 200)
    const round = roundsFor(marker).at(-1)
    assert.ok(round && systemText(round).includes('Revisar em 2026-11-30'), 'the attachment speaker note reaches the model')
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const assistant = await lastAssistant(sessionId)
    assert.equal(assistant.blocks[0].items[0].reviewBy, '2026-11-30')
  })

  test('a date that appears only in the policies the server adds (not user, attachment or tool text) never authorises reviewBy', async () => {
    const marker = `policy-date-${RUN}`
    stub.text = ANSWER
    const r = await chat({ prompt: `[fake:tool] consulte ${marker}`, systemPrompt: 'Prazo interno: 30/11/2026 e 2026-11-30.' })
    assert.equal(r.status, 200)
    assert.ok(systemText(roundsFor(marker).at(-1)).includes('30/11/2026'), 'the date reaches the model in the system prompt')
    const assistant = await lastAssistant(String(r.events.find((e: Loose) => e.type === 'meta').sessionId))
    assert.equal('reviewBy' in assistant.blocks[0].items[0], false)
  })

  test('D79: a review date visible only inside an attached image is not evidence (no OCR): the item and its reason stay, reviewBy goes', async () => {
    const marker = `image-date-${RUN}`
    stub.text = ANSWER
    const r = await chatWithImage({ prompt: `[fake:tool] leia a imagem anexada ${marker}` })
    assert.equal(r.status, 200)
    const round = roundsFor(marker).at(-1)
    const userMessage = round?.body.messages.findLast((m: Loose) => m.role === 'user')
    assert.ok(userMessage?.content.some((part: Loose) => part.type === 'image_url'), 'the image is sent to the model as vision input')
    const sessionId = String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
    const assistant = await lastAssistant(sessionId)
    const item = assistant.blocks[0].items[0]
    assert.equal(item.reason, ITEM.reason, 'the item and its reason are kept')
    assert.equal(item.confidence, 'medium')
    assert.equal('reviewBy' in item, false, 'the server cannot read pixels, so it never shows a date it cannot verify')
    assert.match(assistant.content, /\{\{unc:u1\|0,2 p\.p\.\}\}/, 'the inline mark stays')
  })

  test('marks without a valid item become plain text on every route; items without marks stay a card only', async () => {
    stub.text = 'Valor [[?u2|0,4 p.p.]] solto, e [[?u1|alto]] com item de confiança alta.\n\n' + fence([{ ...ITEM, id: 'u1', confidence: 'high' }])
    const a = await fourRoutes(`[fake:tool] sem item ${RUN}`)
    for (const m of a.persisted) {
      assert.equal((m.blocks ?? []).length, 0, 'the high-confidence item is dropped, so the block is too')
      assert.match(m.content, /Valor 0,4 p\.p\. solto, e alto com item/)
      assert.doesNotMatch(m.content, /\{\{unc|\[\[/)
    }
    stub.text = 'Sem marca no texto.\n\n' + fence([{ ...ITEM, sources: undefined }])
    const b = await fourRoutes(`[fake:tool] sem marca ${RUN}`)
    for (const m of b.persisted) {
      assert.equal(m.blocks.length, 1)
      assert.doesNotMatch(m.content, /\{\{unc/)
      assert.match(m.content, /\{\{block:0\}\}/)
    }
  })

  test('the policy carries the uncertainty paragraph once, only on a data turn; a trivial turn has none; the budget holds', async () => {
    stub.text = 'OK'
    const marker = `policy-${RUN}`
    await chat({ prompt: `[fake:tool] consulte ${marker}` })
    for (const r of roundsFor(marker)) {
      const sys = systemText(r)
      assert.equal(sys.split(UNC_START).length - 1, 1, 'exactly one uncertainty paragraph per round')
      assert.ok(sys.indexOf('Citações: quando um dado') < sys.indexOf(UNC_START), 'right after the citation paragraph')
    }
    const trivial = `trivial-${RUN}`
    await chat({ prompt: `Responda OK ${trivial}`, enabledTools: [] })
    for (const r of roundsFor(trivial)) assert.ok(!systemText(r).includes(UNC_START), 'no uncertainty text on a trivial turn')
  })

  test('CITATIONS=off: no uncertainty policy and no resolution', async () => {
    const prev = env.CITATIONS
    env.CITATIONS = 'off'
    try {
      stub.text = 'OK'
      const marker = `off-${RUN}`
      const r = await chat({ prompt: `[fake:tool] consulte ${marker}` })
      assert.equal(r.status, 200)
      for (const round of roundsFor(marker)) assert.ok(!systemText(round).includes(UNC_START))
    } finally {
      if (prev === undefined) delete env.CITATIONS
      else env.CITATIONS = prev
    }
  })

  test('the real frames of an uncertainty turn match the committed client fixture', async () => {
    stub.text = ANSWER
    const r = await chat({ prompt: `[fake:tool] margem do Sul ${RUN} ${WITH_DATE}` })
    assert.equal(r.status, 200)
    const meta = r.events.find((e: Loose) => e.type === 'meta')
    const reloaded = await lastAssistant(String(meta.sessionId))
    const fin = r.events.find((e: Loose) => e.type === 'blocks')
    assert.deepEqual(fin.blocks, reloaded.blocks)
    assert.equal(fin.content, reloaded.content)
    const recorded = {
      note: 'Recorded from the real server by server/domains/chat/turnUncertainty.test.ts (UPDATE_UNCERTAINTY_TURN=1 rewrites it).',
      events: r.events.filter((e: Loose) => ['tool_call', 'tool_result', 'source', 'token', 'blocks', 'done'].includes(e.type)).map((e: Loose) => (e.type === 'tool_result' ? { ...e, durationMs: 1 } : e)),
      tokenText: r.events.filter((e: Loose) => e.type === 'token').map((e: Loose) => e.value).join(''),
      reloaded: { role: 'assistant', content: reloaded.content, sources: reloaded.sources, blocks: reloaded.blocks ?? [] },
    }
    if (env.UPDATE_UNCERTAINTY_TURN === '1') {
      writeFileSync(FIXTURE, JSON.stringify(recorded, null, 2) + '\n')
      return
    }
    const committed = JSON.parse(readFileSync(FIXTURE, 'utf8'))
    const pick = (x: Loose) => ({
      blocks: x.events.filter((e: Loose) => e.type === 'blocks').map((e: Loose) => ({ content: e.content, sources: e.sources, blocks: e.blocks })),
      tokenText: x.tokenText,
      reloaded: x.reloaded,
    })
    assert.deepEqual(pick(committed), pick(recorded), 'client/e2e/fixtures/uncertainty-turn.json is stale: UPDATE_UNCERTAINTY_TURN=1 node --test server/domains/chat/turnUncertainty.test.ts')
  })
})
