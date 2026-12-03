// C2: source seeds derived from the REAL result shapes of each tool (never from model text), the gating set, and
// history replay. Pure: no database, no gateway.
//
//   node --test server/toolSources.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  genieSourceSeeds,
  vectorSourceSeeds,
  ucFunctionSourceSeeds,
  mcpSourceSeeds,
  webFetchSourceSeeds,
  explorerUrlFor,
  generateImageStaged,
  SOURCE_TOOL_KINDS,
} from './tools.ts'
import { webSearchSourceSeeds } from './webSearch/index.ts'
import { queryVectorIndexRows } from './vectorSearch.ts'
import { stripBlockPlaceholders } from './blocks.ts'
import { registerToolSources, createSourceRegistry } from './citations.ts'

const HOST = { DATABRICKS_HOST: 'adb-123.4.azuredatabricks.net' }
const sqlText = (sql: string) => `A margem caiu.\n\nSQL executado pelo Genie:\n\`\`\`sql\n${sql}\n\`\`\`\n\nResultado:\n| a |\n|---|\n| 1 |`

test('Genie: one uc-table source per table read, CTEs, comments and literals excluded, explorerUrl from the configured host', () => {
  const seeds = genieSourceSeeds({
    title: 'Vendas Varejo',
    resultText: sqlText(
      "WITH x AS (SELECT * FROM varejo_prd.vendas.fato_margem_regional) -- FROM nope.fake.comment\nSELECT 'FROM y.z.literal' AS s, * FROM x JOIN `logistica_prd`.`frete`.`custo_pedido_mensal` c ON 1=1"
    ),
    rowCount: 12,
    env: HOST,
  })
  assert.deepEqual(seeds.map((s) => s.fullName), ['varejo_prd.vendas.fato_margem_regional', 'logistica_prd.frete.custo_pedido_mensal'])
  assert.ok(seeds.every((s) => s.kind === 'uc-table' && s.via === 'Genie Agent Vendas Varejo' && s.rows === 12))
  assert.equal(seeds[0]!.title, 'fato_margem_regional')
  assert.equal(seeds[0]!.explorerUrl, 'https://adb-123.4.azuredatabricks.net/explore/data/varejo_prd/vendas/fato_margem_regional')
})

test('Genie: a two-part name is kept as written and gets no explorerUrl; no host means no explorerUrl', () => {
  const [two] = genieSourceSeeds({ title: 'V', resultText: sqlText('SELECT * FROM vendas.fato'), rowCount: 1, env: HOST })
  assert.equal(two!.fullName, 'vendas.fato')
  assert.equal(two!.explorerUrl, undefined)
  const [noHost] = genieSourceSeeds({ title: 'V', resultText: sqlText('SELECT * FROM a.b.c'), rowCount: 1, env: {} })
  assert.equal(noHost!.explorerUrl, undefined)
})

test('Genie: SQL that does not parse (or no SQL) gives ONE genie source titled with the space, never a guessed table', () => {
  for (const resultText of ['sem sql aqui', sqlText('SELECT 1'), sqlText('')]) {
    const seeds = genieSourceSeeds({ title: 'Vendas Varejo', resultText, rowCount: 0, env: HOST })
    assert.equal(seeds.length, 1)
    assert.equal(seeds[0]!.kind, 'genie')
    assert.equal(seeds[0]!.title, 'Vendas Varejo')
  }
})

test('Genie One: a sql fence yields uc-table sources, otherwise one genie source "Genie One"', () => {
  const withSql = genieSourceSeeds({ title: 'Genie One', one: true, resultText: sqlText('SELECT * FROM c.s.t'), rowCount: 3, env: HOST })
  assert.equal(withSql[0]!.kind, 'uc-table')
  assert.equal(withSql[0]!.via, 'Genie One')
  const without = genieSourceSeeds({ title: 'Genie One', one: true, resultText: '| a |\n|---|\n| 1 |', rowCount: 1, env: HOST })
  assert.deepEqual(without.map((s) => [s.kind, s.title]), [['genie', 'Genie One']])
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
  const { stripForgedStructural, createSourceRegistry, resolveCitations } = await import('./citations.ts')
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
