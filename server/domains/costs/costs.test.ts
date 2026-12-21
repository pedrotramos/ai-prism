// Billed-cost queries for the admin Costs page (server/domains/costs/costs.ts): period
// parsing, the parameterised statements over system.billing.usage and
// system.serving.endpoint_usage, error classification and row shaping. No
// warehouse: the statement executor is injected.
//
//   node --test server/domains/costs/costs.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BREAKDOWNS,
  DEFAULT_PERIOD_DAYS,
  MAX_PERIOD_DAYS,
  CostsError,
  parsePeriod,
  costScope,
  buildCostQuery,
  classifyCostsError,
  queryCosts,
  allocateAiCost,
} from './costs.ts'
import { usageContext, resetResourceTagsCache } from '../../resourceTags.ts'

const NOW = new Date('2026-11-18T15:00:00Z')
const ENV = { AI_PRISM_RESOURCE_TAGS: '{"cost_center":"1234","area":"Finanças"}' }

test('the four breakdowns of the design row, in page order', () => {
  assert.deepEqual(BREAKDOWNS, ['resource', 'model', 'person', 'tag'])
  assert.equal(DEFAULT_PERIOD_DAYS, 30)
  assert.equal(MAX_PERIOD_DAYS, 366)
})

test('parsePeriod: no dates → the last 30 days, today included (UTC)', () => {
  assert.deepEqual(parsePeriod({}, NOW), { from: '2026-10-20', to: '2026-11-18' })
})

test('parsePeriod: explicit ISO dates pass through', () => {
  assert.deepEqual(parsePeriod({ from: '2026-01-01', to: '2026-01-31' }, NOW), { from: '2026-01-01', to: '2026-01-31' })
  assert.deepEqual(parsePeriod({ from: '2026-11-18', to: '2026-11-18' }, NOW), { from: '2026-11-18', to: '2026-11-18' })
})

test('parsePeriod: rejects anything that is not a real ISO date, inverted ranges and spans over the cap', () => {
  const bad = [
    { from: "2026-01-01' OR 1=1 --", to: '2026-01-31' },
    { from: '01/02/2026', to: '2026-01-31' }, // pt-BR display format is never accepted on the wire
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-13-01', to: '2026-13-02' },
    { from: '2026-03-01', to: '2026-02-01' },
    { from: '2024-01-01', to: '2026-01-31' },
    { from: '2026-11-01', to: '2026-11-25' }, // ends in the future
    { from: ['2026-01-01'], to: '2026-01-31' },
    { from: '2026-01-01' }, // half a range
  ]
  for (const q of bad) {
    assert.throws(() => parsePeriod(q, NOW), (e) => e instanceof CostsError && e.status === 400 && e.code === 'bad_period', JSON.stringify(q))
  }
})

test('costScope: application stamp, app tag value, app name and the tag keys (operator keys, then ai_prism_app)', () => {
  const s = costScope({ ...ENV, DATABRICKS_APP_NAME: 'prism-prod' })
  assert.equal(s.application, 'ai-prism')
  assert.equal(s.appTag, 'prism-prod')
  assert.equal(s.appName, 'prism-prod')
  assert.deepEqual(s.tagKeys, ['cost_center', 'area', 'ai_prism_app'])
  const d = costScope({})
  assert.equal(d.appTag, 'ai-prism')
  assert.equal(d.appName, 'ai-prism')
  assert.deepEqual(d.tagKeys, ['ai_prism_app'])
})

function paramMap(parameters: { name: string; value?: unknown }[]) {
  return Object.fromEntries(parameters.map((p) => [p.name, p]))
}

test('every breakdown is one parameterised statement: user input only travels as named parameters', () => {
  const scope = costScope(ENV)
  const period = { from: '2026-10-01', to: '2026-10-31' }
  for (const by of BREAKDOWNS) {
    const q = buildCostQuery(by, { ...period, tagKey: 'cost_center' }, scope)
    assert.ok(!q.statement.includes('2026-10-01'), `${by}: the date is inlined`)
    assert.ok(!q.statement.includes('cost_center'), `${by}: the tag key is inlined`)
    assert.ok(!q.statement.includes("'ai-prism'"), `${by}: the application stamp is inlined`)
    assert.match(q.statement, /system\.serving\.endpoint_usage/)
    assert.match(q.statement, /system\.billing\.usage/)
    assert.match(q.statement, /usage_context\['application'\]\s*=\s*:application/)
    const p = paramMap(q.parameters)
    assert.deepEqual(p.from, { name: 'from', value: '2026-10-01', type: 'DATE' })
    assert.deepEqual(p.to, { name: 'to', value: '2026-10-31', type: 'DATE' })
    assert.deepEqual(p.application, { name: 'application', value: 'ai-prism', type: 'STRING' })
    // every parameter sent is used, and every marker used is sent
    const markers = new Set([...q.statement.matchAll(/(?<![:\w]):([a-z_]+)/g)].map((m) => m[1]))
    assert.deepEqual([...markers].sort(), Object.keys(p).sort(), by)
    assert.ok(Array.isArray(q.columns) && q.columns.length > 0)
    assert.ok(q.columns.includes('usd'))
  }
})

test('resource: app-tagged infra plus the app by name, serving priced once (allocated, not double counted)', () => {
  const q = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, costScope({ DATABRICKS_APP_NAME: 'ai-prism' }))
  assert.match(q.statement, /custom_tags\['ai_prism_app'\]\s*=\s*:app_tag/)
  assert.match(q.statement, /usage_metadata\.app_name\s*=\s*:app_name/)
  assert.match(q.statement, /billing_origin_product\s*<>\s*'MODEL_SERVING'/)
  assert.deepEqual(q.columns, ['product', 'resource_id', 'dbus', 'usd'])
  const p = paramMap(q.parameters)
  assert.equal(p.app_tag!.value, 'ai-prism')
  assert.equal(p.app_name!.value, 'ai-prism')
})

test('model and person: columns of the page tables', () => {
  const scope = costScope({})
  assert.deepEqual(buildCostQuery('model', { from: '2026-10-01', to: '2026-10-31' }, scope).columns, [
    'endpoint_name',
    'requests',
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'dbus',
    'usd',
  ])
  assert.deepEqual(buildCostQuery('person', { from: '2026-10-01', to: '2026-10-31' }, scope).columns, [
    'user_email',
    'requests',
    'total_tokens',
    'dbus',
    'usd',
  ])
})

test('tag: groups infra by custom_tags[:tag_key] and AI calls by usage_context[:tag_key]', () => {
  const q = buildCostQuery('tag', { from: '2026-10-01', to: '2026-10-31', tagKey: 'area' }, costScope(ENV))
  assert.match(q.statement, /custom_tags\[:tag_key\]/)
  assert.match(q.statement, /usage_context\[:tag_key\]/)
  assert.deepEqual(paramMap(q.parameters).tag_key, { name: 'tag_key', value: 'area', type: 'STRING' })
  assert.deepEqual(q.columns, ['tag_value', 'infra_usd', 'ai_usd', 'dbus', 'usd'])
})

test('tag: a key that is not one of the configured tags is refused; none given → the first configured key', () => {
  const scope = costScope(ENV)
  assert.throws(
    () => buildCostQuery('tag', { from: '2026-10-01', to: '2026-10-31', tagKey: "x'] OR 1=1 --" }, scope),
    (e) => e instanceof CostsError && e.status === 400 && e.code === 'bad_tag'
  )
  const q = buildCostQuery('tag', { from: '2026-10-01', to: '2026-10-31' }, scope)
  assert.equal(paramMap(q.parameters).tag_key!.value, 'cost_center')
})

test('an unknown breakdown is a 400, not a query', () => {
  // ?by=model&by=model arrives as an array; it must not be coerced to 'model'
  for (const by of [['model'], ['model', 'model'], undefined, 42]) {
    assert.throws(
      () => buildCostQuery(by, { from: '2026-10-01', to: '2026-10-31' }, costScope({})),
      (e) => e instanceof CostsError && e.status === 400 && e.code === 'bad_breakdown',
      JSON.stringify(by)
    )
  }
  assert.throws(
    () => buildCostQuery('requester; DROP TABLE x', { from: '2026-10-01', to: '2026-10-31' }, costScope({})),
    (e) => e instanceof CostsError && e.status === 400 && e.code === 'bad_breakdown'
  )
})

test('classifyCostsError: missing system-table grants are a friendly 403 no_access, never a 500', () => {
  const noAccess = [
    '[INSUFFICIENT_PERMISSIONS] Insufficient privileges: User does not have USE SCHEMA on Schema system.billing.',
    'PERMISSION_DENIED: User does not have SELECT on Table system.serving.endpoint_usage',
    '[TABLE_OR_VIEW_NOT_FOUND] The table or view `system`.`serving`.`endpoint_usage` cannot be found.',
    'SQL Statement API: You do not have permission to use the SQL Warehouse',
    'SQL Statement API: HTTP 403',
  ]
  for (const m of noAccess) assert.deepEqual(classifyCostsError(new Error(m)), { status: 403, code: 'no_access' }, m)
  assert.deepEqual(classifyCostsError(new Error('SQL_WAREHOUSE_ID não configurado (necessário para executar tools).')), {
    status: 503,
    code: 'no_warehouse',
  })
  assert.deepEqual(classifyCostsError(new Error('Tempo esgotado aguardando o SQL Warehouse.')), { status: 504, code: 'timeout' })
  assert.deepEqual(classifyCostsError(new Error('boom')), { status: 502, code: 'query_failed' })
  assert.deepEqual(classifyCostsError(new CostsError(400, 'bad_period')), { status: 400, code: 'bad_period' })
})

test('queryCosts: runs with the caller token, numbers parsed, totals summed', async () => {
  const calls: { token: string; statement: string; parameters: unknown; opts?: { timeoutMs?: number } }[] = []
  const exec = async (token: string, statement: string, parameters?: unknown, opts?: { timeoutMs?: number }) => {
    calls.push({ token, statement, parameters, opts })
    return {
      columns: ['endpoint_name', 'requests', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'dbus', 'usd'],
      rows: [
        ['databricks-claude-sonnet-5-5', '120', '90000', '10000', '100000', '12.5', '0.875'],
        ['databricks-gpt-5', '30', '2000', '1000', '3000', null, null],
      ],
    }
  }
  const out = await queryCosts({ token: 'fake-obo-token', by: 'model', query: { from: '2026-10-01', to: '2026-10-31' }, env: {}, exec, now: NOW })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.token, 'fake-obo-token')
  assert.ok(calls[0]!.opts!.timeoutMs! >= 60000)
  assert.equal(out.by, 'model')
  assert.deepEqual(out.period, { from: '2026-10-01', to: '2026-10-31' })
  assert.equal(out.currency, 'USD')
  assert.deepEqual(out.rows[0], {
    endpoint_name: 'databricks-claude-sonnet-5-5',
    requests: 120,
    prompt_tokens: 90000,
    completion_tokens: 10000,
    total_tokens: 100000,
    dbus: 12.5,
    usd: 0.875,
  })
  assert.equal(out.rows[1]!.usd, null)
  assert.deepEqual(out.totals, { usd: 0.875, dbus: 12.5, requests: 150, total_tokens: 103000 })
})

test('queryCosts: a bad period never reaches the warehouse', async () => {
  let ran = false
  await assert.rejects(
    queryCosts({ token: 't', by: 'model', query: { from: 'yesterday', to: '2026-10-31' }, env: {}, exec: async () => ((ran = true), { columns: [], rows: [] }), now: NOW }),
    (e) => (e as { code?: string }).code === 'bad_period'
  )
  assert.equal(ran, false)
})

// ---- AI cost allocation: the app's share of an endpoint's bill, by token share ----

// body of one `name AS ( ... )` CTE of a statement (balanced parentheses)
function cteBody(sql: string, name: string): string {
  const start = sql.indexOf(`${name} AS (`)
  assert.ok(start >= 0, `CTE ${name} missing`)
  let i = sql.indexOf('(', start)
  const from = i + 1
  for (let depth = 0; i < sql.length; i++) {
    if (sql[i] === '(') depth++
    else if (sql[i] === ')' && --depth === 0) return sql.slice(from, i)
  }
  assert.fail(`CTE ${name} not closed`)
}

const modelSql = () => buildCostQuery('model', { from: '2026-11-22', to: '2026-11-28' }, costScope(ENV)).statement

test('allocation: the denominator counts every requester of the endpoint, the numerator only this app', () => {
  const sql = modelSql()
  const denominator = cteBody(sql, 'endpoint_tokens')
  assert.match(denominator, /system\.serving\.endpoint_usage/)
  assert.match(denominator, /served_entities/)
  assert.doesNotMatch(denominator, /usage_context/, 'no application/tag filter on the denominator')
  assert.doesNotMatch(denominator, /token_base/, 'the denominator must not be derived from the app rows')
  assert.match(denominator, /BETWEEN :from AND :to/, 'still bounded to the period')
  const numerator = cteBody(sql, 'token_base')
  assert.match(numerator, /usage_context\['application'\] = :application/)
})

test('allocation: golden — endpoint-day 1000 USD, 1,000,000 tokens overall, app 1 token → ≈ 0.001 USD', () => {
  const sql = modelSql()
  const expr = cteBody(sql, 'ai').match(/ec\.usd \* t\.total_tokens \/ NULLIF\(et\.endpoint_total_tokens, 0\) AS usd/)
  assert.ok(expr, 'usd = endpoint usd × app tokens / endpoint tokens')
  const usd = (ec: number, app: number, all: number) => (all === 0 ? null : (ec * app) / all) // the SQL expression, evaluated
  assert.ok(Math.abs(usd(1000, 1, 1_000_000)! - 0.001) < 1e-9)
  // the denominator CTE aggregates all tokens, so the join gives all=1e6 (not app=1)
  assert.match(cteBody(sql, 'endpoint_tokens'), /SUM\(eu\.input_token_count \+ eu\.output_token_count\) AS endpoint_total_tokens/)
})

test('allocation: invariant — the app never costs more than the endpoint-day it shares', () => {
  const rows = [
    [1000, 1, 1_000_000],
    [1000, 500_000, 1_000_000],
    [1000, 1_000_000, 1_000_000],
    [8871.28, 86_110, 2_082_486_999],
  ]
  for (const [ec, app, all] of rows as [number, number, number][]) assert.ok((ec * app) / all <= ec)
  // app tokens are a subset of all tokens only if the denominator is not the app-only sum
  assert.doesNotMatch(cteBody(modelSql(), 'endpoint_tokens'), /FROM token_base/)
})

// ---- P7: a cost tag per installation, Lakebase attribution, allocation invariant ----

test('cost tag: AI_PRISM_COST_TAG wins, else the app name; two installs never share a value', () => {
  resetResourceTagsCache()
  const preview = costScope({ DATABRICKS_APP_NAME: 'aiprism-preview', AI_PRISM_COST_TAG: 'ai-prism-preview' })
  const live = costScope({ DATABRICKS_APP_NAME: 'ai-prism' })
  assert.equal(preview.appTag, 'ai-prism-preview')
  assert.equal(preview.appName, 'aiprism-preview', 'the app itself is still matched by its real name')
  assert.equal(live.appTag, 'ai-prism')
  assert.notEqual(preview.appTag, live.appTag)
  assert.equal(costScope({ DATABRICKS_APP_NAME: 'aiprism-preview' }).appTag, 'aiprism-preview')
  // an invalid value (quote, too long) is ignored: it never reaches a tag or a statement
  assert.equal(costScope({ DATABRICKS_APP_NAME: 'x-app', AI_PRISM_COST_TAG: "a'b" }).appTag, 'x-app')
  // the same value stamps the AI Gateway usage_context, so the AI rows follow it too
  assert.equal(usageContext({ DATABRICKS_APP_NAME: 'a', AI_PRISM_COST_TAG: 'ai-prism-preview' }).ai_prism_app, 'ai-prism-preview')
  assert.equal(usageContext({ DATABRICKS_APP_NAME: 'a', AI_PRISM_COST_TAG: 'ai-prism-preview' }).application, 'ai-prism')
})

test('cost tag: the statements send the per-install value as :app_tag', () => {
  const q = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, costScope({ AI_PRISM_COST_TAG: 'ai-prism-preview' }))
  assert.equal(paramMap(q.parameters).app_tag!.value, 'ai-prism-preview')
})

test('lakebase: with a configured database instance its compute is matched by id, with a named parameter', () => {
  const none = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, costScope({}))
  assert.ok(!none.statement.includes('db_instance'))
  assert.ok(!paramMap(none.parameters).db_instance)
  const scope = costScope({ AI_PRISM_LAKEBASE_INSTANCE_ID: 'proj-1234' })
  assert.equal(scope.lakebaseByInstance, true)
  const q = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, scope)
  assert.match(q.statement, /usage_metadata\.database_instance_id\s*=\s*:db_instance/)
  assert.ok(!q.statement.includes('proj-1234'))
  assert.deepEqual(paramMap(q.parameters).db_instance, { name: 'db_instance', value: 'proj-1234', type: 'STRING' })
  const markers = new Set([...q.statement.matchAll(/(?<![:\w]):([a-z_]+)/g)].map((m) => m[1]))
  assert.deepEqual([...markers].sort(), Object.keys(paramMap(q.parameters)).sort())
  assert.equal(costScope({ AI_PRISM_LAKEBASE_INSTANCE_ID: "x'; DROP" }).lakebaseByInstance, false)
})

test('allocation: per endpoint-day the app share never exceeds that endpoint-day cost (the #194 bug class)', () => {
  // the app made 1 request of a huge endpoint-day: it is billed ~its share, never 100% of it
  const [one] = allocateAiCost([{ endpoint: 'e', day: '2026-11-28', appTokens: 1, endpointTokens: 1_000_000, endpointUsd: 1000 }])
  assert.ok(Math.abs(one!.usd - 0.001) < 1e-9)
  // randomised: many rows on the same endpoint-day sum to at most the endpoint cost
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
  for (let n = 0; n < 200; n++) {
    const endpointTokens = 1 + Math.floor(rnd() * 1e6)
    const endpointUsd = rnd() * 1000
    const parts = 1 + Math.floor(rnd() * 5)
    let left = endpointTokens
    const rows = []
    for (let i = 0; i < parts; i++) {
      const t = i === parts - 1 ? Math.floor(rnd() * left) : Math.floor((rnd() * left) / 2)
      left -= t
      rows.push({ endpoint: 'e', day: 'd', appTokens: t, endpointTokens, endpointUsd })
    }
    const sum = allocateAiCost(rows).reduce((a, r) => a + r.usd, 0)
    assert.ok(sum <= endpointUsd + 1e-9, `${sum} > ${endpointUsd}`)
  }
  // no billing row or no tokens: nothing is invented
  assert.equal(allocateAiCost([{ endpoint: 'e', day: 'd', appTokens: 5, endpointTokens: 0, endpointUsd: 9 }])[0]!.usd, 0)
})

test('allocation SQL: the denominator counts every caller (no application filter) over the same endpoint-day grain', () => {
  const sql = buildCostQuery('model', { from: '2026-10-01', to: '2026-10-31' }, costScope({})).statement
  const et = sql.slice(sql.indexOf('endpoint_tokens AS ('), sql.indexOf('endpoint_cost AS ('))
  assert.ok(et.length > 50)
  assert.ok(!/usage_context/.test(et), 'endpoint_tokens must not filter by application/tag')
  assert.match(et, /GROUP BY 1, 2/)
  assert.match(sql, /ec\.usd \* t\.total_tokens \/ NULLIF\(et\.endpoint_total_tokens, 0\) AS usd/)
  assert.match(sql, /t\.day = et\.day/)
  assert.match(sql, /t\.day = ec\.day/)
})

test('lakebase: Autoscaling project attribution is scoped to this workspace and matches the project UID', () => {
  const workspaceId = '1234567890123456'
  const projectId = 'f907969c-f838-48f8-9fc9-d55ce45019a6'
  const q = buildCostQuery(
    'resource',
    { from: '2026-10-01', to: '2026-10-31' },
    costScope({ DATABRICKS_WORKSPACE_ID: workspaceId, AI_PRISM_LAKEBASE_PROJECT_ID: projectId, AI_PRISM_LAKEBASE_BRANCH_ID: 'br-shiny-bird-d1tlcpc9' })
  )
  const infra = q.statement.slice(q.statement.indexOf('infra AS ('), q.statement.indexOf('\nSELECT'))
  const params = paramMap(q.parameters)

  // Billing is account-wide: workspace scope must guard the whole infra
  // inclusion predicate, including cost-tag and project-ID attribution.
  assert.match(
    infra,
    /WHERE[\s\S]*u\.workspace_id\s*=\s*:workspace_id\s+AND\s*\([\s\S]*u\.billing_origin_product\s*=\s*'LAKEBASE'[\s\S]*u\.usage_metadata\.project_id\s*=\s*:lakebase_project_id/
  )
  assert.deepEqual(params.workspace_id, { name: 'workspace_id', value: workspaceId, type: 'STRING' })
  assert.deepEqual(params.lakebase_project_id, { name: 'lakebase_project_id', value: projectId, type: 'STRING' })
  assert.ok(!q.statement.includes(workspaceId))
  assert.ok(!q.statement.includes(projectId))
})

// The infra WHERE as a list of top-level conjuncts (parenthesis depth 0), to check the
// precedence the warehouse will apply without executing Spark SQL.
function topLevelConjuncts(where: string): string[] {
  const out: string[] = []
  let depth = 0
  let cur = ''
  const tokens = where.split(/(\(|\)|\bAND\b)/)
  for (const t of tokens) {
    if (t === '(') depth++
    if (t === ')') depth--
    if (t === 'AND' && depth === 0) {
      out.push(cur.trim())
      cur = ''
    } else cur += t
  }
  out.push(cur.trim())
  return out
}

test('infra WHERE: the workspace filter is a top-level AND around the whole OR group (tag, app, instance, project)', () => {
  const scope = costScope({ DATABRICKS_WORKSPACE_ID: '1', AI_PRISM_LAKEBASE_PROJECT_ID: 'uid-1', AI_PRISM_LAKEBASE_BRANCH_ID: 'br-1', AI_PRISM_LAKEBASE_INSTANCE_ID: 'inst-1' })
  const sql = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, scope).statement
  const infra = sql.slice(sql.indexOf('infra AS ('), sql.indexOf('\nSELECT'))
  const where = infra.slice(infra.indexOf('WHERE')).replace(/\n\)\s*$/, '')
  const conj = topLevelConjuncts(where.replace(/^WHERE\s+/, ''))
  assert.ok(conj.some((c) => /^u\.workspace_id = :workspace_id$/.test(c)), JSON.stringify(conj))
  const group = conj.find((c) => c.startsWith('('))!
  for (const arm of ['custom_tags', 'app_name = :app_name', 'database_instance_id = :db_instance', 'project_id = :lakebase_project_id']) {
    assert.ok(group.includes(arm), arm)
  }
  assert.ok(!conj.some((c) => /project_id|database_instance_id|custom_tags/.test(c) && !c.startsWith('(')), 'no attribution arm outside the OR group')
  assert.equal(scope.lakebase, 'project')
  // without a workspace id the filter is left out rather than bound to NULL
  const noWs = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, costScope({})).statement
  assert.ok(!noWs.includes('workspace_id'))
  assert.equal(costScope({ DATABRICKS_WORKSPACE_ID: "1' OR 1=1" }).workspaceId, null)
})

test('lakebase scope: project beats instance beats tag-only', () => {
  assert.equal(costScope({}).lakebase, 'tag')
  assert.equal(costScope({ AI_PRISM_LAKEBASE_INSTANCE_ID: 'i' }).lakebase, 'instance')
  assert.equal(costScope({ AI_PRISM_LAKEBASE_INSTANCE_ID: 'i', AI_PRISM_LAKEBASE_PROJECT_ID: 'p', AI_PRISM_LAKEBASE_BRANCH_ID: 'b' }).lakebase, 'project')
  // a project UID without the branch never matches project-wide: fail closed
  const half = costScope({ AI_PRISM_LAKEBASE_PROJECT_ID: 'p' })
  assert.equal(half.lakebase, 'tag')
  assert.equal(half.lakebaseProjectId, null)
  assert.ok(!buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, half).statement.includes('project_id'))
  assert.equal(costScope({ AI_PRISM_LAKEBASE_INSTANCE_ID: 'i', AI_PRISM_LAKEBASE_PROJECT_ID: 'p' }).lakebase, 'instance')
})

test('lakebase: Autoscaling attribution is limited to the attached branch within a shared project', () => {
  const q = buildCostQuery(
    'resource',
    { from: '2026-10-01', to: '2026-10-31' },
    costScope({
      DATABRICKS_WORKSPACE_ID: '1234567890123456',
      AI_PRISM_LAKEBASE_PROJECT_ID: 'project-uid',
      AI_PRISM_LAKEBASE_BRANCH_ID: 'br-preview',
    })
  )
  const infra = q.statement.slice(q.statement.indexOf('infra AS ('), q.statement.indexOf('\nSELECT'))
  const params = paramMap(q.parameters)

  assert.match(
    infra,
    /u\.usage_metadata\.project_id\s*=\s*:lakebase_project_id\s+AND\s+u\.usage_metadata\.branch_id\s*=\s*:lakebase_branch_id/
  )
  assert.deepEqual(params.lakebase_branch_id, { name: 'lakebase_branch_id', value: 'br-preview', type: 'STRING' })
  assert.ok(!q.statement.includes('br-preview'))
})

test('workspace id missing or invalid: infra is closed (constant false, no workspace parameter), the AI part is untouched', () => {
  for (const env of [{}, { DATABRICKS_WORKSPACE_ID: '' }, { DATABRICKS_WORKSPACE_ID: "1' OR '1'='1" }]) {
    const scope = costScope(env)
    assert.equal(scope.infraAvailable, false)
    for (const by of ['resource', 'tag']) {
      const q = buildCostQuery(by, { from: '2026-10-01', to: '2026-10-31', tagKey: 'ai_prism_app' }, scope)
      const infra = q.statement.slice(q.statement.indexOf('infra AS ('), q.statement.indexOf('\nSELECT'))
      assert.match(infra, /AND 1 = 0/)
      assert.ok(!paramMap(q.parameters).workspace_id)
      assert.match(q.statement, /endpoint_usage/)
    }
  }
  assert.equal(costScope({ DATABRICKS_WORKSPACE_ID: '7474653156926430' }).infraAvailable, true)
  const q = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, costScope({ DATABRICKS_WORKSPACE_ID: '7474653156926430' }))
  assert.ok(!/AND 1 = 0/.test(q.statement))
})

test('lakebase branch: the Autoscaling arm needs project AND branch; the branch is a bound parameter inside the LAKEBASE arm', () => {
  const scope = costScope({ DATABRICKS_WORKSPACE_ID: '1', AI_PRISM_LAKEBASE_PROJECT_ID: 'p-uid', AI_PRISM_LAKEBASE_BRANCH_ID: 'br-prev' })
  const sql = buildCostQuery('resource', { from: '2026-10-01', to: '2026-10-31' }, scope).statement
  assert.match(sql, /\(u\.billing_origin_product = 'LAKEBASE' AND u\.usage_metadata\.project_id = :lakebase_project_id AND u\.usage_metadata\.branch_id = :lakebase_branch_id\)/)
  assert.ok(!sql.includes('br-prev'))
  const onlyBranch = costScope({ AI_PRISM_LAKEBASE_BRANCH_ID: 'br-prev' })
  assert.equal(onlyBranch.lakebaseBranchId, null)
})
