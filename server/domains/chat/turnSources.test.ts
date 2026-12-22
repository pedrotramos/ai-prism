// C2: the sources of a turn, wired through the shared turn pipeline (prepareTurn → runAssistantTurn → finishTurn).
// Route parity (/chat, /continue, /regenerate, runTurnHeadless), the `source` SSE event, the `blocks` event with
// sources, persistence in chat_messages.sources, attachment seeding, the gated policy (cost), CITATIONS=off and
// ownership. Real Express app + fake AI Gateway + local pgvector Postgres; the tool itself is stubbed through
// turnDeps.invokeTool (its result shapes are covered by toolSources.test.ts).
//
//   node --test server/domains/chat/turnSources.test.ts
//
// Without the database these are SKIPPED with the reason; CI runs --fail-on-skip.
import { sseData } from '../../../shared/sse.ts'
import test, { before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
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
delete env.DATABRICKS_CLIENT_ID
delete env.DATABRICKS_CLIENT_SECRET
delete env.DATABRICKS_APP_NAME
delete env.DATABRICKS_APP_PORT
delete env.DATABRICKS_APP_URL
for (const k of ['WEB_SEARCH_DISABLED', 'WEB_SEARCH_BACKEND', 'WEB_SEARCH_MCP_SERVICE', 'WEB_SEARCH_CONNECTION', 'BRAVE_SEARCH_API_KEY', 'TAVILY_API_KEY', 'SEARXNG_URL']) delete env[k]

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
const USER = `src-a-${RUN}@test.invalid`
const OTHER = `src-b-${RUN}@test.invalid`
const SP = 'sp-token-not-a-user'
const MODEL = 'databricks-claude-sonnet-5-5'
const GENIE_REF = { kind: 'genie', spaceId: 'fake-space', title: 'Fake space' }

const uc = (fullName: string) => ({ kind: 'uc-table', title: fullName.split('.').pop(), fullName, via: 'Genie Agent Fake space', rows: 4 })
const TOOL_RESULT = 'Margem 31,4% [[S1]] e resíduo [[S9]] final.'
const stub = { calls: 0, text: TOOL_RESULT }
const realInvokeTool = turn.turnDeps.invokeTool

let server: Loose
let base = ''

const as = (email: string, init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } })
const parseSse = (text: string) =>
  text.split('\n\n').map((b) => sseData(b)).filter((d) => d !== null).map((d) => JSON.parse(d as string)).filter((e) => e.type !== 'run') // the detached turn's first frame (runner-t2)
async function readTurn(res: Response): Promise<Loose> {
  const type = res.headers.get('content-type') || ''
  if (res.status === 200 && type.includes('text/event-stream')) return { status: 200, events: parseSse(await res.text()) }
  return { status: res.status, body: await res.json().catch(() => null) }
}
function chat(email: string, payload: Loose, file?: { name: string; text: string }) {
  const form = new FormData()
  form.append('payload', JSON.stringify({ model: MODEL, enabledTools: [], ...payload }))
  if (file) form.append('files', new Blob([file.text], { type: 'text/plain' }), file.name)
  return fetch(`${base}/api/chat`, as(email, { method: 'POST', body: form })).then(readTurn)
}
const postTurn = (email: string, path: string, body: Loose = {}) =>
  fetch(`${base}${path}`, as(email, { method: 'POST', body: JSON.stringify({ model: MODEL, enabledTools: [], ...body }), headers: { 'content-type': 'application/json' } })).then(readTurn)
const cont = (email: string, sid: string, body = {}) => postTurn(email, `/api/sessions/${sid}/continue`, body)
const regen = (email: string, sid: string, mid: string, body = {}) => postTurn(email, `/api/sessions/${sid}/messages/${mid}/regenerate`, body)

async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
async function messages(sessionId: string, email = USER): Promise<Loose[]> {
  const res = await fetch(`${base}/api/sessions/${sessionId}/messages`, as(email))
  return ((await res.json().catch(() => ({}))).messages as Loose[]) ?? []
}
const lastAssistant = async (sid: string) => [...(await messages(sid))].reverse().find((m) => m.role === 'assistant')!
async function newSession(prompt = `Responda apenas com OK. (${RUN})`) {
  const r = await chat(USER, { prompt })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return String(r.events.find((e: Loose) => e.type === 'meta').sessionId)
}
async function appendUserMessage(sessionId: string, content: string, attachments: string[] | null = null) {
  await query(`INSERT INTO chat_messages (session_id, role, content, attachments) VALUES ($1, 'user', $2, $3)`, [sessionId, content, attachments ? JSON.stringify(attachments) : null])
}
const textOf = (c: Loose) => (typeof c === 'string' ? c : (c || []).map((p: Loose) => p?.text || '').join(''))
const lastUser = (body: Loose) => {
  const m = [...(body?.messages || [])].reverse().find((x: Loose) => x.role === 'user')
  return textOf(m?.content)
}
const roundsFor = (marker: string) => gw.requests.filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && lastUser(r.body).includes(marker))
// the gateway layer merges the turn's system messages into one block; the policy is found inside it
const systemText = (round: Loose): string => round.body.messages.filter((m: Loose) => m.role === 'system').map((m: Loose) => textOf(m.content)).join('\n\n')
const POLICY_START = 'Citações: quando um dado da resposta'
/** every citation policy block of a round (from its first words to the next blank line) */
const policyOf = (round: Loose): string[] => {
  const text = systemText(round)
  const out: string[] = []
  for (let i = text.indexOf(POLICY_START); i >= 0; i = text.indexOf(POLICY_START, i + 1)) {
    const end = text.indexOf('\n\n', i)
    out.push(text.slice(i, end < 0 ? undefined : end))
  }
  return out
}
const ENVELOPE = new Set(['meta', 'title', 'variant'])
const core = (events: Loose[]) => events.filter((e) => !ENVELOPE.has(e.type)).map((e) => e.type).filter((t, i, a) => a[i - 1] !== t)

/** one headless turn, the way executeAgentRun drives it */
async function headless(prompt: string, toolRefs: string[]) {
  const sessionId = String(await db.createSession(USER, SP, `agent · ${RUN}`, MODEL, '', []))
  await db.addMessage(USER, SP, { sessionId, role: 'user', content: prompt, attachments: null })
  await withRunIdentity({ runAs: 'user' }, () =>
    usage.runWithUsageScope({ email: USER, token: SP, kind: 'scheduled', sessionId, tags: { agent_id: '7', agent_run_id: '42' } }, () =>
      turn.runTurnHeadless({
        email: USER,
        token: SP,
        requestId: `req-${randomUUID().slice(0, 6)}`,
        sessionId,
        userText: prompt,
        opts: { model: MODEL, systemPrompt: 'Você é um agente.', reasoningEffort: null, toolRefs, lang: 'en' },
        signal: new AbortController().signal,
      })
    )
  )
  return sessionId
}

describe('turn sources', { skip: SKIP }, () => {
  before(async () => {
    const { app }: Loose = await import('../../index.ts')
    await new Promise((resolve: Loose) => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    base = `http://127.0.0.1:${(server.address() as Loose).port}`
    turn.turnDeps.invokeTool = (async () => {
      stub.calls++
      return { resultText: stub.text, chartCandidates: [], sources: [uc('varejo_prd.vendas.fato_margem_regional'), uc('logistica_prd.frete.custo_pedido_mensal')] }
    }) as never
  })

  after(async () => {
    turn.turnDeps.invokeTool = realInvokeTool
    await new Promise((r) => {
      server?.close(r)
      server?.closeAllConnections()
    })
    await gw?.close()
    await query(`DELETE FROM usage_ledger WHERE user_email = ANY($1)`, [[USER, OTHER]]).catch(() => {})
    await query(`DELETE FROM chat_sessions WHERE user_email = ANY($1)`, [[USER, OTHER]]).catch(() => {})
  })

  /** Runs a tool turn on /chat, /regenerate and /continue; returns the three responses and the persisted answers. */
  async function threeRoutes(prompt: string, body: Loose = { enabledTools: [GENIE_REF] }) {
    const sid = await newSession()
    const viaChat = await chat(USER, { prompt, sessionId: sid, ...body })
    const chatMsg = await lastAssistant(sid)
    const viaRegen = await regen(USER, sid, chatMsg.id, body)
    const regenMsg = await lastAssistant(sid)
    await appendUserMessage(sid, prompt)
    const viaCont = await cont(USER, sid, body)
    const contMsg = await lastAssistant(sid)
    for (const [name, r] of [['chat', viaChat], ['regenerate', viaRegen], ['continue', viaCont]] as const) assert.equal(r.status, 200, `${name}: ${JSON.stringify(r.body)}`)
    return { sid, viaChat, viaRegen, viaCont, persisted: [chatMsg, regenMsg, contMsg] }
  }

  test('a tool turn streams a `source` event after tool_result and persists the numbered sources with the canonical content, identically on chat, regenerate, continue and headless', async () => {
    const marker = `parity-${RUN}`
    const { viaChat, viaRegen, viaCont, persisted } = await threeRoutes(`[fake:tool] consulte ${marker}`)
    const headlessSid = await headless(`[fake:tool] consulte ${marker}`, ['genie-one'])
    const headlessMsg = await lastAssistant(headlessSid)

    for (const [name, r] of [['chat', viaChat], ['regenerate', viaRegen], ['continue', viaCont]] as const) {
      assert.deepEqual(core(r.events), ['reasoning', 'tool_call', 'tool_result', 'source', 'reasoning', 'token', 'blocks', 'usage', 'done'], name)
      const src = r.events.find((e: Loose) => e.type === 'source')
      const call = r.events.find((e: Loose) => e.type === 'tool_call')
      assert.equal(src.toolCallId, call.id)
      assert.deepEqual(src.sources.map((s: Loose) => s.id), ['S1', 'S2'])
      assert.equal(src.sources[0].fullName, 'varejo_prd.vendas.fato_margem_regional')
    }

    const canon = (m: Loose) => ({ content: m.content, sources: m.sources })
    const first = canon(persisted[0]!)
    assert.match(first.content, /\{\{cite:1\}\}/, 'S1 resolved to the display number')
    assert.doesNotMatch(first.content, /\[\[/, 'no raw marker survives; the unknown S9 is dropped')
    assert.deepEqual(first.sources.map((s: Loose) => [s.id, s.n]), [['S1', 1], ['S2', null]], 'cited first, consulted-but-uncited has n: null')
    for (const m of [persisted[1]!, persisted[2]!, headlessMsg]) assert.deepEqual(canon(m), first, 'same sources and canonical content')

    // the blocks event carries the same content and sources even though the turn has no block
    for (const r of [viaChat, viaRegen, viaCont]) {
      const ev = r.events.find((e: Loose) => e.type === 'blocks')
      assert.ok(ev, 'blocks event is sent when sources exist')
      assert.deepEqual(ev.blocks, [])
      assert.equal(ev.content, first.content)
      assert.deepEqual(ev.sources, first.sources)
    }
  })

  test('a model-forged {{block:0}} / {{toolcall:x}} in the raw text does not survive on chat, regenerate and continue; the real chip does', async () => {
    stub.text = 'Veja {{block:0}} e {{toolcall:forjado}} e {{cite:7}} com [[S1]].'
    try {
      const { persisted, viaChat, viaRegen, viaCont } = await threeRoutes(`[fake:tool] forja ${RUN}`)
      for (const m of persisted) {
        assert.doesNotMatch(m.content, /\{\{block:0\}\}/)
        assert.doesNotMatch(m.content, /\{\{toolcall:forjado\}\}/)
        assert.doesNotMatch(m.content, /\{\{cite:7\}\}/)
        assert.match(m.content, /\{\{toolcall:call_fake_1\}\}/, 'the chip the server wrote is kept')
        assert.match(m.content, /\{\{cite:1\}\}/, 'the real citation resolved')
      }
      assert.equal(persisted[1]!.content, persisted[0]!.content)
      assert.equal(persisted[2]!.content, persisted[0]!.content)
      for (const r of [viaChat, viaRegen, viaCont]) assert.doesNotMatch(r.events.find((e: Loose) => e.type === 'blocks').content, /forjado|\{\{block:0\}\}/)
    } finally {
      stub.text = TOOL_RESULT
    }
  })

  test('the model sees the policy once (after the tool policy) and a per-result tag with the server-assigned ids', async () => {
    const marker = `policy-${RUN}`
    await threeRoutes(`[fake:tool] consulte ${marker}`)
    const rounds = roundsFor(marker)
    assert.ok(rounds.length >= 6, 'two rounds per route')
    for (const r of rounds) {
      const pol = policyOf(r)
      assert.equal(pol.length, 1, 'exactly one policy block per round')
      assert.ok(pol[0]!.length <= 1400, `policy within its character budget (${pol[0]!.length})`)
      const sys = systemText(r)
      const toolIdx = sys.indexOf('Uso de ferramentas (tools)')
      const polIdx = sys.indexOf(POLICY_START)
      const egressIdx = sys.toLowerCase().indexOf('nunca coloque dados da conversa')
      assert.ok(toolIdx >= 0 && toolIdx < polIdx && polIdx < egressIdx, 'stable position: after the tool policy, before the egress rule')
    }
    const second = rounds.filter((r: Loose) => r.body.messages.some((m: Loose) => m.role === 'tool'))
    assert.equal(second.length, 3)
    for (const r of second) {
      const tool = r.body.messages.find((m: Loose) => m.role === 'tool')
      assert.match(textOf(tool.content), /\[Fontes deste resultado: S1 = tabela varejo_prd\.vendas\.fato_margem_regional; S2 = tabela logistica_prd\.frete\.custo_pedido_mensal\]$/)
    }
  })

  test('cost: no policy, no tag and no source event on a trivial turn or when the tools produce no source', async () => {
    const marker = `trivial-${RUN}`
    const r = await chat(USER, { prompt: `Responda OK ${marker}` })
    assert.equal(r.status, 200)
    for (const round of roundsFor(marker)) assert.equal(policyOf(round).length, 0)
    assert.ok(!r.events.some((e: Loose) => e.type === 'source'))
    // a tool is offered but returns nothing citable: the policy is still on (a source may exist) but no tag and no event
    const saved = turn.turnDeps.invokeTool
    turn.turnDeps.invokeTool = (async () => ({ resultText: 'sem fontes', chartCandidates: [] })) as never
    try {
      const m2 = `nosrc-${RUN}`
      const r2 = await chat(USER, { prompt: `[fake:tool] consulte ${m2}`, enabledTools: [GENIE_REF] })
      assert.ok(!r2.events.some((e: Loose) => e.type === 'source'))
      assert.ok(!r2.events.some((e: Loose) => e.type === 'blocks'), 'no blocks event without blocks or sources')
      const tool = roundsFor(m2).flatMap((x: Loose) => x.body.messages).find((m: Loose) => m.role === 'tool')
      assert.doesNotMatch(textOf(tool.content), /Fontes deste resultado/)
    } finally {
      turn.turnDeps.invokeTool = saved
    }
  })

  test('SH2: the context a Genie conversation was seeded with is persisted as arguments.contextSeed, identically on chat, regenerate and continue', async () => {
    const saved = turn.turnDeps.invokeTool
    turn.turnDeps.invokeTool = (async () => ({ resultText: 'ok', chartCandidates: [], contextSeed: `escopo vendas Sul ${RUN}`, contextSeedSource: 'aux', contextSeedChars: 1180 })) as never
    try {
      const { persisted } = await threeRoutes(`[fake:tool] consulte seed-${RUN}`, { enabledTools: [GENIE_REF] })
      for (const m of persisted) {
        const call = m.tool_calls?.[0]
        assert.equal(call?.args?.contextSeed, `escopo vendas Sul ${RUN}`, 'on the author\'s own tool call')
        // SH8: the size and the source ride with it, for the chip on the Genie step
        assert.equal(call?.args?.contextSeedSource, 'aux')
        assert.equal(call?.args?.contextSeedChars, 1180)
      }
    } finally {
      turn.turnDeps.invokeTool = saved
    }
  })

  test('SH8: the REAL Genie One tool (server/domains/chat/tools.ts, no invokeTool stub) returns the seed text, its source and its size; a call with no seed returns none', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
    const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js')
    const { z } = await import('zod')
    const http = await import('node:http')
    const tools = await import('./tools.ts')
    const questions: string[] = []
    const httpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', async () => {
        const server = new McpServer({ name: 'genie-one-fixture', version: '1.0.0' })
        server.registerTool('genie_ask', { inputSchema: { question: z.string(), conversation_id: z.string().optional() } }, async ({ question }) => {
          questions.push(question)
          return { content: [{ type: 'text', text: 'answer' }], structuredContent: { status: 'COMPLETED', conversation_id: `conv-${questions.length}` } }
        })
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        res.on('close', () => {
          transport.close().catch(() => {})
          server.close().catch(() => {})
        })
        await server.connect(transport)
        await transport.handleRequest(req, res, chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined)
      })
    })
    await new Promise<void>((resolve) => httpServer.listen({ port: 0, host: '127.0.0.1' }, resolve))
    const previousHost = env.DATABRICKS_HOST
    const previousUrl = env.GENIE_ONE_MCP_URL
    env.DATABRICKS_HOST = `http://127.0.0.1:${(httpServer.address() as Loose).port}`
    delete env.GENIE_ONE_MCP_URL
    try {
      const sid = await newSession()
      const seedDeps = {
        env: {},
        hasPriorGenieUse: async () => true,
        loadThread: async () => [
          { id: '1', role: 'user', content: 'Escopo vendas Sul', sent_by: USER },
          { id: '2', role: 'assistant', content: 'Resposta anterior', sent_by: USER },
          { id: '3', role: 'user', content: 'Pergunta atual', sent_by: USER },
        ],
        listCompactions: async () => [],
        claim: async () => true,
        release: async () => {},
        complete: async () => ({ text: 'Escopo: vendas da região Sul.' }),
      }
      const seeded: Loose = await tools.invokeTool('fixture-token', { kind: 'genie-one' } as never, { question: 'Quanto vendemos?' }, { sessionId: sid, email: USER, seedDeps: seedDeps as never })
      assert.equal(seeded.contextSeed, 'Escopo: vendas da região Sul.')
      assert.equal(seeded.contextSeedSource, 'aux')
      assert.equal(seeded.contextSeedChars, 'Escopo: vendas da região Sul.'.length)
      // the same chat's second call continues the conversation: no seed, none of the fields
      const plain: Loose = await tools.invokeTool('fixture-token', { kind: 'genie-one' } as never, { question: 'E no Norte?' }, { sessionId: sid, email: USER, seedDeps: seedDeps as never })
      assert.ok(!('contextSeed' in plain) && !('contextSeedSource' in plain) && !('contextSeedChars' in plain))
    } finally {
      if (previousHost === undefined) delete env.DATABRICKS_HOST
      else env.DATABRICKS_HOST = previousHost
      if (previousUrl === undefined) delete env.GENIE_ONE_MCP_URL
      else env.GENIE_ONE_MCP_URL = previousUrl
      httpServer.closeAllConnections?.()
      await new Promise((resolve) => httpServer.close(resolve))
    }
  })

  test('attachments of the last user message are seeded identically on chat, continue and regenerate (S1 = the file)', async () => {
    const marker = `attach-${RUN}`
    const sid = await newSession()
    const viaChat = await chat(USER, { prompt: `Resuma ${marker}`, sessionId: sid }, { name: 'politica.txt', text: 'Política de margem.' })
    assert.equal(viaChat.status, 200, JSON.stringify(viaChat.body))
    const chatMsg = await lastAssistant(sid)
    const viaRegen = await regen(USER, sid, chatMsg.id)
    assert.equal(viaRegen.status, 200)
    const sid2 = await newSession()
    await appendUserMessage(sid2, `Resuma ${marker}`, ['politica.txt'])
    const viaCont = await cont(USER, sid2)
    assert.equal(viaCont.status, 200)
    const rounds = roundsFor(marker)
    assert.ok(rounds.length >= 3)
    for (const r of rounds) {
      const pol = policyOf(r)
      assert.equal(pol.length, 1)
      assert.match(pol[0]!, /Anexos: S1 = politica\.txt/)
    }
    for (const m of [chatMsg, await lastAssistant(sid), await lastAssistant(sid2)]) {
      assert.deepEqual(m.sources.map((s: Loose) => [s.id, s.kind, s.title, s.n]), [['S1', 'file', 'politica.txt', null]])
    }
  })

  test('CITATIONS=off: no policy, no tag, no resolution, no source event; the marker text is left as written', async () => {
    env.CITATIONS = 'off'
    try {
      const marker = `off-${RUN}`
      const sid = await newSession()
      const r = await chat(USER, { prompt: `[fake:tool] consulte ${marker}`, sessionId: sid, enabledTools: [GENIE_REF] })
      assert.equal(r.status, 200)
      for (const round of roundsFor(marker)) assert.equal(policyOf(round).length, 0)
      const tool = roundsFor(marker).flatMap((x: Loose) => x.body.messages).find((m: Loose) => m.role === 'tool')
      assert.doesNotMatch(textOf(tool.content), /Fontes deste resultado/)
      assert.ok(!r.events.some((e: Loose) => e.type === 'source'))
      const m = await lastAssistant(sid)
      assert.match(m.content, /\[\[S1\]\]/)
      assert.equal(m.sources, null)
    } finally {
      delete env.CITATIONS
    }
  })

  test('CITATIONS=off still strips a model-written tool chip while preserving the server-written chip', async () => {
    const previousText = stub.text
    env.CITATIONS = 'off'
    stub.text = 'literal {{toolcall:call_fake_1}}'
    try {
      const marker = `off-structural-${RUN}`
      const sid = await newSession()
      const r = await chat(USER, { prompt: `[fake:tool] consulte ${marker}`, sessionId: sid, enabledTools: [GENIE_REF] })
      assert.equal(r.status, 200)
      const message = await lastAssistant(sid)
      assert.equal((message.content.match(/\{\{toolcall:call_fake_1\}\}/g) || []).length, 1)
    } finally {
      stub.text = previousText
      delete env.CITATIONS
    }
  })

  test('stored sources are returned on reload even with CITATIONS=off', async () => {
    const sid = await newSession()
    await chat(USER, { prompt: `[fake:tool] consulte reload-${RUN}`, sessionId: sid, enabledTools: [GENIE_REF] })
    env.CITATIONS = 'off'
    try {
      const m = await lastAssistant(sid)
      assert.equal(m.sources.length, 2)
    } finally {
      delete env.CITATIONS
    }
  })

  test('history replay never shows the model an old marker', async () => {
    const sid = await newSession()
    await chat(USER, { prompt: `[fake:tool] primeira ${RUN}`, sessionId: sid, enabledTools: [GENIE_REF] })
    const marker = `replay-${RUN}`
    await chat(USER, { prompt: `Responda OK ${marker}`, sessionId: sid })
    for (const round of roundsFor(marker)) {
      const all = round.body.messages.map((m: Loose) => textOf(m.content)).join('\n')
      assert.doesNotMatch(all, /\{\{cite:/)
      assert.doesNotMatch(all, /\[\[S\d/)
    }
  })

  test('ownership: another user cannot read the sources of a session they do not own', async () => {
    const sid = await newSession()
    await chat(USER, { prompt: `[fake:tool] dono ${RUN}`, sessionId: sid, enabledTools: [GENIE_REF] })
    assert.equal((await lastAssistant(sid)).sources.length, 2)
    assert.deepEqual(await messages(sid, OTHER), [], 'a non-owner gets no message, hence no sources')
    const direct = await fetch(`${base}/api/sessions/${sid}`, as(OTHER))
    assert.ok(direct.status === 404 || direct.status === 403, `session read by a non-owner: ${direct.status}`)
  })
})
