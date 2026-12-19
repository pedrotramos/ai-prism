// Security C-01 / C-02 (release 2.1.0): a UC tool ref comes from the client (`enabledTools`). It only NAMES a function: the turn offers and calls what the
// catalog returns for it, the kind is derived server-side, and identifiers are quoted. The warehouse is a fetch mock that records every statement.
//
//   node --test server/ucToolRefs.security.test.ts
import test, { beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { buildToolDefs, invokeTool, quoteIdent, canonicalRefKind } from './tools.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const realFetch = globalThis.fetch
let statements: { statement: string; parameters: Loose[] }[] = []
// the discovered functions of the fake catalog: cat.sch.name
const CATALOG = new Set(['main.tools.double_it'])

function respond(rows: (string | null)[][], cols: string[] = ['c']) {
  return new Response(JSON.stringify({ status: { state: 'SUCCEEDED' }, manifest: { schema: { columns: cols.map((name) => ({ name })) } }, result: { data_array: rows } }), { status: 200 })
}

beforeEach(() => {
  statements = []
  process.env.DATABRICKS_HOST = 'https://ws.example.com'
  process.env.SQL_WAREHOUSE_ID = 'wh1'
  globalThis.fetch = (async (_url: Loose, init: Loose) => {
    const body = JSON.parse(init.body)
    statements.push({ statement: body.statement, parameters: body.parameters || [] })
    const p = Object.fromEntries((body.parameters || []).map((x: Loose) => [x.name, x.value]))
    if (/information_schema\.routines/.test(body.statement)) {
      const fq = `${p.cat}.${p.sch}.${p.name}`
      return CATALOG.has(fq) ? respond([[p.cat, p.sch, p.name, 'doubles a number']]) : respond([])
    }
    if (/information_schema\.parameters/.test(body.statement)) return respond([['x', 'INT', 'the number']])
    return respond([['42']])
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
})

const UC_PARAMS = [{ name: 'x', type: 'INT', comment: '', jsonSchema: { type: 'integer' } }]
const ucRef = (over: Loose = {}) => ({ kind: 'uc', catalog: 'main', schema: 'tools', name: 'double_it', fullName: 'main.tools.double_it', params: UC_PARAMS, ...over })
const build = (refs: Loose[], toolPolicy: Loose = {}) => buildToolDefs(refs, 'tok', 'ana@example.com', { includePython: false, toolPolicy })
const callsOfFunction = () => statements.filter((s) => /^SELECT `/.test(s.statement))

test('C-01: a ref whose name carries a backtick and SQL is dropped and never reaches the warehouse as a function call', async () => {
  const evil = ucRef({ name: 'double_it`(1) UNION SELECT secret FROM main.hr.salaries -- ' })
  const built = await build([evil])
  assert.equal(built.tools.length, 0)
  assert.equal(built.resolvers.size, 0)
  assert.equal(callsOfFunction().length, 0)
  // the only statement is the exact-match lookup, with the client text bound as a parameter, never in the SQL text
  assert.ok(statements.every((s) => !s.statement.includes('UNION')))
})

test('C-01: a valid discovered function still works end to end, rebuilt from the catalog', async () => {
  const built = await build([ucRef({ comment: 'client comment', params: [{ name: 'y', type: 'STRING', jsonSchema: { type: 'string' } }] })])
  assert.equal(built.tools.length, 1)
  const [name, resolver] = [...built.resolvers.entries()][0]! as Loose
  // the params and the comment are the catalog's (x INT), not the client's
  assert.deepEqual(resolver.ref.params.map((p: Loose) => p.name), ['x'])
  assert.equal(resolver.ref.comment, 'doubles a number')
  const out = await invokeTool('tok', resolver, { x: 21 })
  assert.match(out.resultText, /42/)
  assert.equal(callsOfFunction().length, 1)
  assert.equal(callsOfFunction()[0]?.statement, 'SELECT `main`.`tools`.`double_it`(:p0)')
  assert.ok(name.startsWith('uc__'))
})

test('C-01: an unknown (not discovered) function is dropped, a system function too', async () => {
  const built = await build([ucRef({ name: 'other' }), ucRef({ catalog: 'system', schema: 'ai', name: 'python_exec' })])
  assert.equal(built.tools.length, 0)
  assert.equal(callsOfFunction().length, 0)
})

test('C-01: non-string identifiers are dropped without a lookup', async () => {
  const built = await build([ucRef({ catalog: { $ne: 1 } }), ucRef({ schema: ['a'] })])
  assert.equal(built.tools.length, 0)
  assert.equal(statements.length, 0)
})

test('C-01 (defense in depth): quoteIdent doubles backticks and refuses control characters', () => {
  assert.equal(quoteIdent('a`b'), '`a``b`')
  assert.equal(quoteIdent('plain'), '`plain`')
  for (const bad of ['a\nb', 'a\u0000b', 'a\u007fb', '', 3, null, undefined]) assert.throws(() => quoteIdent(bad), /invalid identifier/)
})

test('C-01 (defense in depth): a resolver whose ref was tampered with after resolution cannot inject', async () => {
  const resolver = { kind: 'uc', ref: { catalog: 'main', schema: 'tools', name: 'f`) ; DROP TABLE x; --', params: [] } }
  const out = await invokeTool('tok', resolver as Loose, {}).catch((e: Error) => ({ resultText: String(e.message) }))
  const sql = callsOfFunction()[0]?.statement ?? ''
  assert.ok(!sql || sql.includes('`f``) ; DROP TABLE x; --`'), sql)
  assert.ok(out)
})

test('C-02: with UC disabled, a ref with a missing kind, a forged kind or a mismatched kind offers no tool and runs no SQL', async () => {
  const noKind = ucRef()
  delete (noKind as Loose).kind
  const refs = [noKind, ucRef({ kind: 'python' }), ucRef({ kind: 'UC' }), ucRef({ kind: 'genie' }), ucRef({ kind: 'vector-search' }), ucRef({ kind: 7 }), ucRef({ kind: null })]
  const built = await build(refs, { uc: false })
  assert.equal(built.tools.length, 0)
  assert.equal(built.resolvers.size, 0)
  assert.equal(statements.length, 0)
})

test('C-02: a mismatched client kind never turns a ref into a UC tool, even with UC enabled', async () => {
  const built = await build([ucRef({ kind: 'genie' }), ucRef({ kind: 'vector-search' }), ucRef({ kind: 'bogus' })])
  assert.equal(built.tools.length, 0)
  assert.equal(statements.length, 0)
})

test('C-02: with UC enabled, a kind-less UC-shaped ref is canonicalized to uc (old session refs keep working)', async () => {
  const noKind = ucRef()
  delete (noKind as Loose).kind
  assert.equal(canonicalRefKind(noKind), 'uc')
  const built = await build([noKind])
  assert.equal(built.tools.length, 1)
})

test('C-02: canonicalRefKind keeps known kinds, ignores forged ones', () => {
  for (const k of ['uc', 'genie', 'genie-one', 'vector-search', 'mcp-external', 'agent']) assert.equal(canonicalRefKind({ kind: k }), k)
  for (const k of ['python', 'UC', 'x', 1, {}]) assert.equal(canonicalRefKind({ kind: k, catalog: 'a', schema: 'b', name: 'c', params: [] }), null)
  assert.equal(canonicalRefKind(null), null)
  assert.equal(canonicalRefKind({}), null)
})
