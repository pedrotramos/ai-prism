// C2: source seeds derived from the REAL result shapes of each tool (never from model text), the gating set, and
// history replay. Pure: no database, no gateway.
//
//   node --test server/toolSources.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  genieAssetSeeds,
  genieOneSeeds,
  vectorSourceSeeds,
  ucFunctionSourceSeeds,
  mcpSourceSeeds,
  webFetchSourceSeeds,
  explorerUrlFor,
  generateImageStaged,
  SOURCE_TOOL_KINDS,
} from './domains/chat/tools.ts'
import { webSearchSourceSeeds } from './domains/web/webSearch/index.ts'
import { queryVectorIndexRows } from './domains/chat/vectorSearch.ts'
import { stripBlockPlaceholders } from './domains/chat/blocks.ts'
import { registerToolSources, createSourceRegistry, type SourceSeed } from './domains/chat/citations.ts'
import type { GenieAssetRefs } from './domains/genie/genieProvenance.ts'
import type { verifyAssets } from './assetVerify.ts'

const HOST = { DATABRICKS_HOST: 'adb-123.4.azuredatabricks.net' }
const sqlText = (sql: string) => `A margem caiu.\n\nSQL executado pelo Genie:\n\`\`\`sql\n${sql}\n\`\`\`\n\nResultado:\n| a |\n|---|\n| 1 |`

const ROOM = '0123456789abcdef0123456789abcdef'
const OLD = 'fedcba9876543210fedcba9876543210'
const refs = (o: Partial<GenieAssetRefs> = {}): GenieAssetRefs => ({ agents: [], tables: [], threads: [], snippets: 0, deepLink: null, unclassified: 0, ...o })
const ver = (o: Partial<Awaited<ReturnType<typeof verifyAssets>>> = {}) => ({ tables: [], agents: [], failed: 0, ms: 1, ...o })
const vt = (fullName: string, kind: 'uc-table' | 'uc-view' | 'uc-metric-view' = 'uc-table', visible = true) => ({ fullName, kind, visible })
const kinds = (seeds: SourceSeed[]) => seeds.map((s) => s.kind)

test('Genie One routed to an agent: agent first (linked when visible), then the typed assets (metric view, view, table), knowledge, thread, Genie One itself', () => {
  const seeds = genieAssetSeeds({
    refs: refs({
      agents: [{ spaceId: ROOM, linkText: 'Fraude (texto do link)' }],
      tables: ['c.s.tab', 'c.s.vw', 'c.s.mv'],
      threads: [{ threadId: OLD, linkText: 'conversa anterior' }],
      snippets: 3,
      deepLink: 'https://adb-123.4.azuredatabricks.net/one/chat/threads/' + 'a'.repeat(32),
    }),
    verified: ver({ agents: [{ spaceId: ROOM, title: 'Assistente de Fraude', visible: true }], tables: [vt('c.s.tab'), vt('c.s.vw', 'uc-view'), vt('c.s.mv', 'uc-metric-view')] }),
    via: 'Genie One',
    self: { kind: 'genie', title: 'Genie One', url: 'https://adb-123.4.azuredatabricks.net/one/chat/threads/' + 'a'.repeat(32) },
    rows: 7,
    env: { ...HOST, DATABRICKS_WORKSPACE_ID: '555' },
  })
  assert.deepEqual(kinds(seeds), ['genie-agent', 'uc-metric-view', 'uc-view', 'uc-table', 'knowledge', 'genie-thread', 'genie'])
  assert.equal(seeds[0]!.title, 'Assistente de Fraude')
  assert.equal(seeds[0]!.explorerUrl, `https://adb-123.4.azuredatabricks.net/genie/rooms/${ROOM}?o=555`)
  assert.ok(seeds.slice(1, 4).every((s) => s.via === 'Genie Agent Assistente de Fraude'), 'one routed agent names the via')
  assert.equal(seeds[1]!.explorerUrl, 'https://adb-123.4.azuredatabricks.net/explore/data/c/s/mv')
  assert.equal(seeds[1]!.rows, 7)
  assert.equal(seeds[2]!.rows, undefined, 'rows only on the first asset')
  assert.deepEqual([seeds[4]!.title, seeds[4]!.count], ['Assistente de Fraude', 3])
  assert.equal(seeds[5]!.url, `https://adb-123.4.azuredatabricks.net/one/chat/threads/${OLD}`)
  assert.equal(seeds[6]!.url?.endsWith('a'.repeat(32)), true)
})

test('links only for assets the user token confirmed: an unseen asset keeps its name, type uc-table and no link', () => {
  const seeds = genieAssetSeeds({
    refs: refs({ agents: [{ spaceId: ROOM, linkText: 'Fraude' }], tables: ['c.s.hidden', 'c.s.failed'] }),
    verified: ver({ agents: [{ spaceId: ROOM, title: 'Fraude', visible: false }], tables: [vt('c.s.hidden', 'uc-table', false)] }),
    via: 'Genie One',
    env: HOST,
  })
  const [agent, hidden, failed] = seeds
  assert.equal(agent!.explorerUrl, undefined)
  assert.equal(agent!.title, 'Fraude', 'the link text is the fallback title')
  assert.deepEqual([hidden!.kind, hidden!.explorerUrl, hidden!.fullName], ['uc-table', undefined, 'c.s.hidden'])
  assert.deepEqual([failed!.kind, failed!.explorerUrl], ['uc-table', undefined])
  assert.equal(hidden!.via, 'Genie Agent Fraude')
})

test('several routed agents or none: assets are attributed to Genie One', () => {
  const two = genieAssetSeeds({ refs: refs({ agents: [{ spaceId: ROOM, linkText: 'A' }, { spaceId: OLD, linkText: 'B' }], tables: ['c.s.t'] }), verified: ver(), via: 'Genie One', env: HOST })
  assert.equal(two.find((s) => s.kind === 'uc-table')!.via, 'Genie One')
  const none = genieAssetSeeds({ refs: refs({ tables: ['c.s.t'] }), verified: ver({ tables: [vt('c.s.t')] }), via: 'Genie One', env: HOST })
  assert.equal(none[0]!.via, 'Genie One')
})

test('the 10-per-call cap drops threads and the self entry before an asset', () => {
  const tables = Array.from({ length: 8 }, (_, i) => `c.s.t${i}`)
  const seeds = genieAssetSeeds({
    refs: refs({ agents: [{ spaceId: ROOM, linkText: 'A' }], tables, threads: [{ threadId: OLD, linkText: 't' }], snippets: 2 }),
    verified: ver({ tables: tables.map((t) => vt(t)) }),
    via: 'Genie One',
    self: { kind: 'genie', title: 'Genie One', url: 'https://adb-123.4.azuredatabricks.net/one/chat/threads/' + 'a'.repeat(32) },
    env: HOST,
  })
  const reg = createSourceRegistry([])
  const added = registerToolSources(reg, 'c1', seeds)
  assert.equal(added.length, 10)
  assert.equal(added.filter((s) => s.kind === 'uc-table').length, 8)
  assert.ok(added.some((s) => s.kind === 'knowledge'))
  assert.ok(!added.some((s) => s.kind === 'genie'), 'self is last, so the cap cuts it')
})

test('direct per-space call: the tables, then the space itself as a genie-agent (R3), never a guessed table', () => {
  const seeds = genieAssetSeeds({
    refs: refs({ tables: ['varejo.vendas.fato'] }),
    verified: ver({ tables: [vt('varejo.vendas.fato')], agents: [{ spaceId: ROOM, title: 'Vendas Varejo', visible: true }] }),
    via: { agentTitle: 'Vendas Varejo' },
    self: { kind: 'genie-agent', spaceId: ROOM, title: 'Vendas Varejo' },
    rows: 12,
    env: HOST,
  })
  assert.deepEqual(kinds(seeds), ['uc-table', 'genie-agent'])
  assert.deepEqual([seeds[0]!.via, seeds[0]!.rows, seeds[0]!.title], ['Genie Agent Vendas Varejo', 12, 'fato'])
  assert.equal(seeds[1]!.explorerUrl, `https://adb-123.4.azuredatabricks.net/genie/rooms/${ROOM}`)
  const noSql = genieAssetSeeds({ refs: refs(), verified: ver(), via: { agentTitle: 'Vendas Varejo' }, self: { kind: 'genie-agent', spaceId: ROOM, title: 'Vendas Varejo' }, env: HOST })
  assert.deepEqual(noSql.map((s) => [s.kind, s.title, s.explorerUrl]), [['genie-agent', 'Vendas Varejo', undefined]])
})

test('Genie One with nothing found: just Genie One itself, with the deep link', () => {
  const url = 'https://adb-123.4.azuredatabricks.net/one/chat/threads/' + 'a'.repeat(32)
  const seeds = genieAssetSeeds({ refs: refs(), verified: ver(), via: 'Genie One', self: { kind: 'genie', title: 'Genie One', url }, env: HOST })
  assert.deepEqual(seeds.map((s) => [s.kind, s.title, s.url]), [['genie', 'Genie One', url]])
})

test('genieSeedsFor: GENIE_ONE_LINK_SOURCES=off seeds SQL tables and self only, and verifies only what it will link', async () => {
  const fetched: string[] = []
  const fetchImpl = (async (u: string) => { fetched.push(String(u)); return new Response(JSON.stringify({ table_type: 'METRIC_VIEW' }), { status: 200 }) }) as unknown as typeof fetch
  const text = `[Fraude](https://adb-123.4.azuredatabricks.net/genie/rooms/${ROOM}) [k](#snippet-11111111-1111-4111-8111-111111111111)`
  const state = { conversation_id: 'a'.repeat(32), deep_link: 'https://adb-123.4.azuredatabricks.net/one/chat/threads/' + 'a'.repeat(32), query_items: [{ sql: 'SELECT * FROM c.s.t' }] }
  const off = await genieOneSeeds({ token: 'tok', text, state, rowCount: 1, env: { ...HOST, GENIE_ONE_LINK_SOURCES: 'off' }, fetchImpl })
  assert.deepEqual(kinds(off), ['uc-metric-view', 'genie'])
  const on = await genieOneSeeds({ token: 'tok', text, state, rowCount: 1, env: HOST, fetchImpl })
  assert.deepEqual(kinds(on), ['genie-agent', 'uc-metric-view', 'knowledge', 'genie'])
  assert.ok(fetched.every((u) => new URL(u).host === 'adb-123.4.azuredatabricks.net'))
})

test('explorerUrlFor: three-part names only, each part percent-encoded, https workspace host', () => {
  assert.equal(explorerUrlFor('c.s.t', HOST), 'https://adb-123.4.azuredatabricks.net/explore/data/c/s/t')
  assert.equal(explorerUrlFor('c.s.t u', HOST), 'https://adb-123.4.azuredatabricks.net/explore/data/c/s/t%20u')
  assert.equal(explorerUrlFor('s.t', HOST), undefined)
  assert.equal(explorerUrlFor('c.s.t', { DATABRICKS_HOST: 'https://adb-9.cloud.databricks.com/' }), 'https://adb-9.cloud.databricks.com/explore/data/c/s/t')
})

test('Vector Search: one document source per distinct doc and page when a page column exists', () => {
  const cols = ['chunk', 'file_name', 'page_number']
  const rows = [['x', 'docs/Política.pdf', 14], ['y', 'docs/Política.pdf', 14], ['z', 'docs/Política.pdf', 15], ['w', 'outro.pdf', 2]]
  const seeds = vectorSourceSeeds('c.s.idx', cols, rows)
  assert.deepEqual(seeds.map((s) => [s.kind, s.title, s.page]), [['document', 'Política.pdf', '14'], ['document', 'Política.pdf', '15'], ['document', 'outro.pdf', '2']])
  assert.ok(seeds.every((s) => s.via === 'idx'))
})

test('Vector Search: without a page column the documents are deduped; without a doc column it is one index source', () => {
  const noPage = vectorSourceSeeds('c.s.idx', ['chunk', 'path'], [['x', 'a/b.pdf'], ['y', 'a/b.pdf'], ['z', 'c.pdf']])
  assert.deepEqual(noPage.map((s) => [s.title, s.page]), [['b.pdf', undefined], ['c.pdf', undefined]])
  const none = vectorSourceSeeds('c.s.idx', ['chunk', 'score_text'], [['x', 'y']])
  assert.deepEqual(none.map((s) => [s.kind, s.title, s.fullName]), [['index', 'idx', 'c.s.idx']])
  assert.deepEqual(vectorSourceSeeds('c.s.idx', ['chunk'], []), [], 'no hit, no source')
})

test('queryVectorIndexRows returns the rows next to the text (empty result: text only)', async () => {
  const realFetch = globalThis.fetch
  const prev = process.env.DATABRICKS_HOST
  process.env.DATABRICKS_HOST = 'https://example.invalid'
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ manifest: { columns: [{ name: 'chunk' }, { name: 'file_name' }] }, result: { data_array: [['t', 'a.pdf']] } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
  try {
    const out = await queryVectorIndexRows('tok', 'c.s.idx', ['chunk', 'file_name'], 'q', 3)
    assert.deepEqual(out.columns, ['chunk', 'file_name'])
    assert.deepEqual(out.rows, [['t', 'a.pdf']])
    assert.match(out.text, /### Resultado 1/)
  } finally {
    globalThis.fetch = realFetch
    if (prev === undefined) delete process.env.DATABRICKS_HOST
    else process.env.DATABRICKS_HOST = prev
  }
})

test('web_search: one web source per result from the structured items; a javascript: URL is rejected', () => {
  const seeds = webSearchSourceSeeds({
    kind: 'results',
    provider: 'p',
    query: 'q',
    results: [
      { title: 'Relatório', url: 'https://example.com/a?x=1', snippet: 's', publishedAt: '2026-11-01' },
      { title: 'Mau', url: 'javascript:alert(1)', snippet: 's' },
      { title: 'Dados', url: 'data:text/html,hi', snippet: 's' },
      { title: 'Outro', url: 'http://example.org/b', snippet: 's' },
    ],
  })
  assert.deepEqual(seeds.map((s) => [s.kind, s.title, s.url]), [['web', 'Relatório', 'https://example.com/a?x=1'], ['web', 'Outro', 'http://example.org/b']])
  assert.equal(seeds[0]!.publishedAt, '2026-11-01')
  // an answer-kind result carries its sources
  const answer = webSearchSourceSeeds({ kind: 'answer', provider: 'p', query: 'q', answer: 'x', sources: [{ url: 'https://a.example/x', title: 'T' }, { url: 'javascript:1' }] })
  assert.deepEqual(answer.map((s) => s.url), ['https://a.example/x'])
  assert.deepEqual(webSearchSourceSeeds(null), [])
})

test('web_fetch: only the fetched http(s) URL; the title is the page title or the host', () => {
  assert.deepEqual(webFetchSourceSeeds('https://example.com/p', 'Página'), [{ kind: 'web', title: 'Página', url: 'https://example.com/p', via: 'example.com' }])
  assert.equal(webFetchSourceSeeds('https://example.com/p', '')[0]!.title, 'example.com')
  assert.deepEqual(webFetchSourceSeeds('javascript:alert(1)', 'x'), [])
})

test('UC function: three-part name from the resolver ref', () => {
  const [s] = ucFunctionSourceSeeds({ catalog: 'c', schema: 's', name: 'calc_margem' })
  assert.deepEqual([s!.kind, s!.title, s!.fullName], ['uc-function', 'calc_margem', 'c.s.calc_margem'])
})

test('external MCP: the title is the tool label, never result text', () => {
  const [s] = mcpSourceSeeds({ kind: 'mcp-external', label: 'Slack · buscar', connectionName: 'slack_conn', ref: { connectionName: 'slack_conn' } })
  assert.deepEqual([s!.kind, s!.title, s!.via], ['mcp', 'Slack · buscar', 'slack_conn'])
  assert.equal(mcpSourceSeeds.length, 1, 'takes only the resolver: no way to pass result text')
  assert.deepEqual(mcpSourceSeeds({ kind: 'mcp-external-error', label: 'X' }), [])
})

test('Python, image generation and artifact tools are never sources', async () => {
  for (const k of ['python', 'image-gen', 'mcp-external-error']) assert.equal(SOURCE_TOOL_KINDS.has(k), false, k)
  for (const k of ['genie', 'genie-one', 'vector-search', 'web-search', 'web-fetch', 'uc', 'mcp-external']) assert.equal(SOURCE_TOOL_KINDS.has(k), true, k)
  const out = await generateImageStaged('tok', { prompt: 'p' }, { email: 'a@b.c', lang: 'en', imageModel: 'img-enabled' }, {
    generateImage: async () => ({ dataUrls: ['data:image/png;base64,AAAA'], usage: null }),
    putImageDataUrl: async () => ({ volumePath: '/v/x.png', contentType: 'image/png' }),
    deleteImageFile: async () => {},
  } as never)
  assert.equal((out as { sources?: unknown }).sources, undefined)
})

test('seeds registered from real shapes respect the registry caps', () => {
  const reg = createSourceRegistry([])
  const cols = ['chunk', 'file_name']
  const rows = Array.from({ length: 30 }, (_, i) => ['t', `d${i}.pdf`])
  assert.equal(registerToolSources(reg, 'c1', vectorSourceSeeds('c.s.idx', cols, rows)).length, 10)
})

test('history replay: stripBlockPlaceholders removes {{cite:…}} and reduces {{unc:id|v}} to v', () => {
  assert.equal(stripBlockPlaceholders('Margem 31,4%{{cite:1,2}} e {{unc:u1|0,2 p.p.}} sobrando.\n\n{{block:0}}'), 'Margem 31,4% e 0,2 p.p. sobrando.')
  assert.equal(stripBlockPlaceholders('{{toolcall:abc}}\n\nTexto'), 'Texto')
})

test('stripForgedStructural and resolveCitations leave fenced code and code spans byte-for-byte as written', async () => {
  const { stripForgedStructural, createSourceRegistry, resolveCitations } = await import('./domains/chat/citations.ts')
  const raw = [
    'Texto `{{block:0}}` e `{{toolcall:x}}` e `[[S1]]` e `{{cite:1}}`.',
    '',
    '```text',
    '{{block:0}} {{toolcall:abc}} {{cite:2}} {{unc:u1|v}} [[S1]] [[?u1|v]]',
    '```',
    '',
    '~~~',
    '{{block:1}}',
    '~~~',
  ].join('\n')
  assert.equal(stripForgedStructural(raw), raw)
  const resolved = resolveCitations(raw, createSourceRegistry([]), [], { keepStructural: true })
  assert.equal(resolved.content, raw)
  assert.equal(resolveCitations(raw, createSourceRegistry([]), []).content, raw)
  // outside code the same markers are removed
  assert.equal(stripForgedStructural('a {{block:0}} b {{toolcall:x}} c'), 'a  b  c')
})
