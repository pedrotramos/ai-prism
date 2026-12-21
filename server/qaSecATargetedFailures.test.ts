import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { buildToolDefs, quoteIdent } from './domains/chat/tools.ts'
import { readToolPolicy, resetToolPolicyCache } from './toolPolicyGuard.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const realFetch = globalThis.fetch
let statements: { statement: string; parameters: Loose[] }[] = []

function respond(rows: (string | null)[][]) {
  return new Response(JSON.stringify({
    status: { state: 'SUCCEEDED' },
    manifest: { schema: { columns: [{ name: 'c' }] } },
    result: { data_array: rows },
  }), { status: 200 })
}

beforeEach(() => {
  statements = []
  resetToolPolicyCache()
  process.env.DATABRICKS_HOST = 'https://ws.example.com'
  process.env.SQL_WAREHOUSE_ID = 'wh1'
  globalThis.fetch = (async (_url: Loose, init: Loose) => {
    const body = JSON.parse(init.body)
    statements.push({ statement: body.statement, parameters: body.parameters || [] })
    const params = Object.fromEntries((body.parameters || []).map((item: Loose) => [item.name, item.value]))
    if (/information_schema\.routines/.test(body.statement)) return respond([[params.cat, params.sch, params.name, 'function']])
    if (/information_schema\.parameters/.test(body.statement)) return respond([['x', 'INT', 'input']])
    return respond([['42']])
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
})

test('C-01: quoteIdent rejects every Unicode control character', () => {
  assert.throws(() => quoteIdent('part\u0085name'), /invalid identifier/)
})

test('C-03: an older overlapping policy read cannot replace the newer last-known-good value', async () => {
  let resolveOlder!: (value: Record<string, boolean>) => void
  let resolveNewer!: (value: Record<string, boolean>) => void
  const olderValue = new Promise<Record<string, boolean>>((resolve) => { resolveOlder = resolve })
  const newerValue = new Promise<Record<string, boolean>>((resolve) => { resolveNewer = resolve })
  const deps = { warn: () => {}, now: () => 1000 }

  const older = readToolPolicy('qa@example.com', 'token', { ...deps, get: () => olderValue })
  const newer = readToolPolicy('qa@example.com', 'token', { ...deps, get: () => newerValue })
  resolveNewer({ uc: false })
  await newer
  resolveOlder({ uc: true })
  await older

  const outage = await readToolPolicy('qa@example.com', 'token', { ...deps, get: async () => { throw new Error('db down') } })
  assert.equal(outage.policy.uc, false)
})

test('C-01 latency: the same UC function is resolved once across turns inside the cache TTL', async () => {
  const ref = { kind: 'uc', catalog: 'main', schema: 'tools', name: 'double_it', params: [] }
  const build = () => buildToolDefs([ref], 'cache-token', 'qa@example.com', { includePython: false })

  await build()
  const initialStatementCount = statements.length
  await build()

  assert.equal(initialStatementCount, 2)
  assert.equal(statements.length, initialStatementCount)
})
