// startScheduledTurn (sched-t3, design-schedules-jobs.md 5.4, 14.3 T3): a scheduled run is an ordinary chat turn AS THE USER (TurnRunner.start with route 'schedule'
// and runAs 'user'), on the fake AI Gateway and the local pgvector Postgres.
//
//   AC4 parity snapshot: the request the model receives (model, messages, tools, tool_choice, temperature) equals /api/chat's for the same prompt and user
//   + one NEW chat per run, titled with the schedule's name; the ledger rows are the user's with kind 'scheduled'; the user's token (never an SP token) is what the gateway sees;
//     the per-user turn cap (TURN_MAX_ACTIVE_PER_USER) is honoured; runAs app_sp is refused on the schedule route
//
//   node --test server/domains/chat/turnScheduled.pg.test.ts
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
const db = await import('../../db/lifecycle.ts')
const { turnRunner } = await import('./turnRunner.ts')
const offlineGw = await import('../schedules/offlineGateway.ts')
const offlineCopy = await import('../../../shared/schedulesOffline.ts')

const RUN = randomUUID().slice(0, 8)
const OWNER = `sched-${RUN}@test.invalid`
const USER_TOKEN = `user-token-${RUN}`
const MODEL = 'databricks-claude-sonnet-5-5'

let server: Loose
let base = ''
async function query(sql: string, params?: unknown[]): Promise<Loose[]> {
  const c = new pg.Client({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: false })
  await c.connect()
  try {
    return (await c.query(sql, params)).rows
  } finally {
    await c.end()
  }
}
const as = (email: string, init: Loose = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-forwarded-email': email } })
const run = (id: string, over: Loose = {}) => ({ runId: id, scheduleId: `s${id}`, name: `Resumo ${id} ${RUN}`, prompt: `Responda OK (${RUN}-${id})`, language: null, model: MODEL, tools: [], ...over })
const modelCalls = (before: number) => gw.requests.slice(before).filter((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream)

before(async () => {
  if (SKIP) return
  const { app }: Loose = await import('../../index.ts')
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve)
  })
  base = `http://127.0.0.1:${server.address().port}`
  await db.ensureSchema(OWNER, 'x')
})
after(async () => {
  if (SKIP) return
  await new Promise((r) => {
    server?.close(r)
    server?.closeAllConnections()
  })
  await gw?.close()
  await query(`DELETE FROM usage_ledger WHERE user_email = $1`, [OWNER]).catch(() => {})
  await query(`DELETE FROM chat_sessions WHERE user_email = $1`, [OWNER]).catch(() => {})
})

/** the fields of a model request that the user's prompt, tools and options decide (not ids, titles or timing) */
const prepared = (r: Loose) => ({ model: r.body.model, temperature: r.body.temperature, tools: r.body.tools ?? null, tool_choice: r.body.tool_choice ?? null, messages: r.body.messages })

describe('startScheduledTurn', { skip: SKIP }, () => {
  test('AC4 snapshot: the prepared request equals /api/chat\'s for the same prompt and user (plain, and with a tool)', async () => {
    for (const prompt of [`Responda OK (${RUN}-plain)`, `Crie um documento com o título "Relatório ${RUN}" [fake:tool:create_document]`]) {
      const before = gw.requests.length
      const form = new FormData()
      form.append('payload', JSON.stringify({ prompt, model: MODEL, enabledTools: ['artifact:document'] }))
      const res = await fetch(`${base}/api/chat`, as(OWNER, { method: 'POST', body: form }))
      assert.equal(res.status, 200)
      await res.text()
      const viaChat = modelCalls(before)[0]
      const mid = gw.requests.length
      const started = await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('p', { prompt, tools: ['artifact:document'] }) })
      const r = await started.done
      assert.equal(r.status, 'succeeded', JSON.stringify(r))
      const viaSchedule = modelCalls(mid)[0]
      assert.ok(viaChat && viaSchedule)
      assert.deepEqual(prepared(viaSchedule), prepared(viaChat))
    }
  })

  test('one NEW chat per run, titled with the schedule name, with the user message and an answer; the run row has the session', async () => {
    const a = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('a') })).done
    const b = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('b') })).done
    assert.equal(a.status, 'succeeded')
    assert.equal(b.status, 'succeeded')
    assert.notEqual(a.sessionId, b.sessionId)
    for (const [r, id] of [[a, 'a'], [b, 'b']] as const) {
      const s = (await query(`SELECT title FROM chat_sessions WHERE id = $1 AND user_email = $2`, [r.sessionId, OWNER]))[0]
      assert.equal(s.title, `Resumo ${id} ${RUN}`)
      const msgs = await query(`SELECT role FROM chat_messages WHERE session_id = $1 ORDER BY id`, [r.sessionId])
      assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant'])
      const tr = (await query(`SELECT route, run_as, status FROM turn_runs WHERE id = $1`, [r.turnRunId]))[0]
      assert.deepEqual({ route: tr.route, run_as: tr.run_as, status: tr.status }, { route: 'schedule', run_as: 'user', status: 'succeeded' })
    }
  })

  test('AC: usage lands on the USER: ledger rows belong to the owner, the turn rows are kind scheduled, and the gateway is called with the user token', async () => {
    const before = gw.requests.length
    const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('u') })).done
    assert.equal(r.status, 'succeeded')
    const rows = await query(`SELECT kind, user_email FROM usage_ledger WHERE session_id = $1`, [r.sessionId])
    assert.ok(rows.some((x) => x.kind === 'scheduled'), JSON.stringify(rows))
    assert.ok(rows.every((x) => x.user_email === OWNER), JSON.stringify(rows))
    const calls = gw.requests.slice(before).filter((x: Loose) => x.path === '/serving-endpoints/chat/completions')
    assert.ok(calls.length >= 1)
    for (const c of calls) assert.equal(c.authorization, `Bearer ${USER_TOKEN}`)
  })

  test('the per-user turn cap is honoured: at the cap start() throws turn_limit and creates NO chat', async () => {
    const hold = gw.hold((r: Loose) => r.path === '/serving-endpoints/chat/completions' && r.body?.stream && JSON.stringify(r.body.messages).includes(`${RUN}-held`))
    const cap = turnRunner.maxActivePerUser
    const held: Loose[] = []
    for (let i = 0; i < cap; i++) held.push(await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run(`h${i}`, { prompt: `Responda OK (${RUN}-held ${i})` }) }))
    const chats = (await query(`SELECT count(*)::int AS n FROM chat_sessions WHERE user_email = $1`, [OWNER]))[0].n
    await assert.rejects(turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('over') }), (e: Loose) => e.code === 'turn_limit')
    assert.equal((await query(`SELECT count(*)::int AS n FROM chat_sessions WHERE user_email = $1`, [OWNER]))[0].n, chats)
    hold.release()
    for (const h of held) assert.equal((await h.done).status, 'succeeded')
  })

  test('TurnRunner.start refuses the app SP on the schedule route', async () => {
    await assert.rejects(
      turnRunner.start({ ownerEmail: OWNER, token: USER_TOKEN, sessionId: '1', route: 'schedule', runAs: 'app_sp' }, async () => {}),
      /user/
    )
  })

  test('offline tools (sched-g-t4): interactive_only refs are STRIPPED (0 gateway MCP calls, no tool for the model), the model is told, and the run chat opens with the notice; the run still succeeds', async () => {
    offlineGw.setOfflineGatewayStatusForTest('denied')
    try {
      const before = gw.requests.length
      const tools = [{ kind: 'genie-one' }, { kind: 'mcp-external', connectionName: `conn_${RUN}` }]
      const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('off', { tools, language: 'pt' }) })).done
      assert.equal(r.status, 'succeeded', JSON.stringify(r))
      const reqs = gw.requests.slice(before)
      assert.equal(reqs.filter((x: Loose) => /mcp/i.test(x.path)).length, 0, 'not one call to a gateway MCP service')
      const model = modelCalls(before)[0]
      const names = (model.body.tools ?? []).map((t: Loose) => t.function?.name)
      assert.ok(!names.includes('ask_genie_one'), 'Genie One is not offered')
      // only what the schedule recorded: web search was not recorded, so it is neither offered nor disclosed
      const dropped = offlineCopy.splitOfflineTools(tools, 'denied').dropped
      assert.equal(dropped.length, 2)
      const text = (c: Loose) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: Loose) => p?.text ?? '').join('') : '')
      assert.ok(model.body.messages.some((m: Loose) => m.role === 'system' && text(m.content).includes(offlineCopy.offlineDirective(dropped, 'pt'))), 'the directive line reaches the model')
      const rows = await query(`SELECT role, content, blocks FROM chat_messages WHERE session_id = $1 ORDER BY id`, [r.sessionId])
      assert.deepEqual(rows.map((m) => m.role), ['user', 'assistant'])
      // the notice is a PART of the answer, as the client reads it: { type: 'schedule-run-notice', tools: [...] }, placed at the top
      const blocks = rows[1]!.blocks as Loose[]
      const at = blocks.findIndex((b) => b?.type === 'schedule-run-notice')
      assert.ok(at >= 0, 'the answer carries the schedule-run-notice block')
      assert.deepEqual(blocks[at], offlineCopy.runNoticeBlock(dropped))
      assert.ok(String(rows[1]!.content).startsWith(`{{block:${at}}}`), 'and its placeholder is the first thing in the content')
    } finally {
      offlineGw.setOfflineGatewayStatusForTest('unknown')
    }
  })

  test('offline tools (sched-g-t4): with nothing to strip the request is unchanged (no directive, no notice) and a proven offline tool is kept', async () => {
    const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('on', { tools: ['artifact:document'], language: 'pt' }) })).done
    assert.equal(r.status, 'succeeded')
    const rows = await query(`SELECT content, blocks FROM chat_messages WHERE session_id = $1 AND role = 'assistant'`, [r.sessionId])
    assert.ok(!(rows[0]!.blocks ?? []).some((b: Loose) => b?.type === 'schedule-run-notice'))
    assert.ok(!/Nesta execução/.test(String(rows[0]!.content)))
  })

  test('sched-g-t4: a schedule recorded with web-search and genie-one OFFERS both tools and calls each gateway MCP service exactly once, with the OFFLINE bearer (never the SP token)', async () => {
    gw.mcpServices(true)
    // earlier turns probed the managed service while it was off (a cached `down`): start from a cold cache, as a schedule's first run does
    ;(await import('../web/webSearch/index.ts')).resetWebSearchForTests()
    const before = gw.requests.length
    const prompt = `Pesquise e consulte [fake:tool:web_search][fake:args:${Buffer.from('{"query":"bitcoin"}').toString('base64url')}] [fake:tool:ask_genie_one][fake:args:${Buffer.from('{"question":"vendas"}').toString('base64url')}]`
    const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('tools', { prompt, tools: ['web-search', 'genie-one'], language: 'pt' }) })).done
    assert.equal(r.status, 'succeeded', JSON.stringify(r))
    const reqs = gw.requests.slice(before)
    const names = (modelCalls(before)[0].body.tools ?? []).map((t: Loose) => t.function?.name)
    assert.ok(names.includes('web_search') && names.includes('ask_genie_one'), `both tool defs are offered: ${names}`)
    const calls = (path: string) => reqs.filter((x: Loose) => x.path === `/ai-gateway/mcp-services/${path}` && x.body?.method === 'tools/call')
    assert.equal(calls('system.ai.web_search').length, 1, 'one web search call')
    assert.equal(calls('system.ai.genie_one_mcp').length, 1, 'one Genie One call')
    for (const x of [...calls('system.ai.web_search'), ...calls('system.ai.genie_one_mcp')]) assert.equal(x.authorization, `Bearer ${USER_TOKEN}`, 'the offline bearer, whoever else holds a token')
    gw.mcpServices(false)
    const rows = await query(`SELECT blocks FROM chat_messages WHERE session_id = $1 AND role = 'assistant'`, [r.sessionId])
    assert.ok(!(rows[0]!.blocks ?? []).some((b: Loose) => b?.type === 'schedule-run-notice'), 'nothing was withheld: no notice')
  })

  test('SEC-D: scheduled external MCP writes are refused as headless before dispatch', async () => {
    gw.mcpServices(true)
    offlineGw.setOfflineGatewayStatusForTest('ok')
    try {
      const before = gw.requests.length
      const args = Buffer.from(JSON.stringify({ question: 'create a record' })).toString('base64url')
      const prompt = `[fake:tool:mcp_genie_one_mcp__genie_ask][fake:args:${args}]`
      const result = await (await turn.startScheduledTurn({
        ownerEmail: OWNER,
        token: USER_TOKEN,
        run: run('headless-mcp-write', {
          prompt,
          tools: [{ kind: 'mcp-external', connectionName: 'system.ai.genie_one_mcp' }],
        }),
      })).done
      const calls = gw.requests.slice(before).filter((request: Loose) => request.path === '/ai-gateway/mcp-services/system.ai.genie_one_mcp' && request.body?.method === 'tools/call')
      const modelRequests = modelCalls(before)
      const offered = [...new Set(modelRequests.flatMap((request: Loose) => (request.body.tools ?? []).map((tool: Loose) => tool.function?.name)))]
      const toolResults = modelRequests.flatMap((request: Loose) => request.body.messages.filter((message: Loose) => message.role === 'tool').map((message: Loose) => message.content))
      assert.ok(modelRequests.some((request: Loose) => JSON.stringify(request.body.messages).includes('mcp_write_headless')), `tool result should carry mcp_write_headless; turn=${JSON.stringify(result)} offered=${JSON.stringify(offered)} toolResults=${JSON.stringify(toolResults)} requests=${JSON.stringify(gw.requests.slice(before).map((request: Loose) => [request.path, request.body?.method]))}`)
      assert.equal(calls.length, 0, 'headless write must never reach the MCP server')
    } finally {
      gw.mcpServices(false)
      offlineGw.setOfflineGatewayStatusForTest('unknown')
    }
  })

  test('sched-g-journey-fix: a schedule ACCEPTED from a card that used web search + Genie One records both, and its run offers web_search and makes one search call; a tool in the accept body is ignored', async () => {
    const sched = await import('../../db/schedules.ts')
    const pid = randomUUID()
    const sid = (await query(`INSERT INTO chat_sessions (user_email, title, model) VALUES ($1, 'proposal', 'm') RETURNING id`, [OWNER]))[0]!.id
    const block = { type: 'schedule-proposal', proposalId: pid, name: `Bitcoin ${RUN}`, prompt: 'x', cadence: { freq: 'hourly', minute: 0, tz: 'America/Sao_Paulo' }, language: 'pt', stagedBy: OWNER, tools: ['web_search', 'genie_one'] }
    await query(`INSERT INTO chat_messages (session_id, role, content, blocks) VALUES ($1, 'assistant', 'a', $2::jsonb)`, [sid, JSON.stringify([block])])
    // the HTTP body is {proposalId} and nothing else reaches acceptScheduleProposal; the route test pins that, here the store's own signature has no tools
    const accepted = await sched.acceptScheduleProposal(OWNER, pid, new Date())
    assert.equal(accepted.kind, 'created')
    const id = accepted.kind === 'created' ? accepted.schedule.id : '0'
    try {
      const rec = (await query(`SELECT tools FROM schedules WHERE id = $1::bigint`, [id]))[0]!.tools
      assert.deepEqual([...rec].sort(), ['genie-one', 'web-search'])
      gw.mcpServices(true)
      ;(await import('../web/webSearch/index.ts')).resetWebSearchForTests()
      const before = gw.requests.length
      const prompt = `Pesquise [fake:tool:web_search][fake:args:${Buffer.from('{"query":"bitcoin"}').toString('base64url')}]`
      const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('accepted', { prompt, tools: rec, language: 'pt' }) })).done
      assert.equal(r.status, 'succeeded', JSON.stringify(r))
      const names = (modelCalls(before)[0].body.tools ?? []).map((t: Loose) => t.function?.name)
      assert.ok(names.includes('web_search'), `the accepted schedule's run offers web search: ${names}`)
      assert.equal(gw.requests.slice(before).filter((x: Loose) => x.path === '/ai-gateway/mcp-services/system.ai.web_search' && x.body?.method === 'tools/call').length, 1, 'one search call')
    } finally {
      gw.mcpServices(false)
      await query(`DELETE FROM schedules WHERE id = $1::bigint`, [id]).catch(() => {})
    }
  })

  test('sched-g-t4: a scheduled turn does not offer web search when its recorded tools omit it, even with a warm availability cache', async () => {
    gw.mcpServices(true)
    const webSearch = await import('../web/webSearch/index.ts')
    webSearch.resetWebSearchForTests()
    try {
      await webSearch.warmWebSearch({ token: USER_TOKEN, email: OWNER })
      const before = gw.requests.length
      const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('no-web-search', { tools: ['genie-one'] }) })).done
      assert.equal(r.status, 'succeeded', JSON.stringify(r))
      const names = (modelCalls(before)[0].body.tools ?? []).map((t: Loose) => t.function?.name)
      assert.ok(!names.includes('web_search') && !names.includes('web_fetch'), `unrecorded web search must be withheld: ${names}`)
      assert.ok(names.includes('ask_genie_one'), 'the recorded Genie One is offered')
      assert.equal(gw.requests.slice(before).filter((x: Loose) => x.path === '/ai-gateway/mcp-services/system.ai.web_search').length, 0, 'not one call to the search service')
    } finally {
      gw.mcpServices(false)
      webSearch.resetWebSearchForTests()
    }
  })

  test('sched-g-t4: image-gen is STRIPPED with the notice, an agent grant too (unproven), and an unknown string is ignored without failing the run', async () => {
    const before = gw.requests.length
    const r = await (await turn.startScheduledTurn({ ownerEmail: OWNER, token: USER_TOKEN, run: run('strip', { tools: ['image-gen', 'agent:k1', 'definitely-not-a-tool'], language: 'pt' }) })).done
    assert.equal(r.status, 'succeeded', JSON.stringify(r))
    const names = (modelCalls(before)[0].body.tools ?? []).map((t: Loose) => t.function?.name)
    assert.ok(!names.includes('generate_image'), 'no image tool')
    const rows = await query(`SELECT blocks FROM chat_messages WHERE session_id = $1 AND role = 'assistant'`, [r.sessionId])
    const notice = (rows[0]!.blocks ?? []).find((b: Loose) => b?.type === 'schedule-run-notice')
    assert.deepEqual(notice?.tools, ['image_generation', 'agents'])
  })
})
