// The offline grant's constants (sched-g-t2, design-schedules-jobs.md §15.4, D-3): the scope allowlist is an invariant, so it is tested as one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { AUTHORIZE_ENDPOINT_PATH, BASE_SCOPES, EXPIRING_WINDOW_DAYS, FORBIDDEN_SCOPES, OFFLINE_SCOPES, REFRESH_TTL_MINUTES, SCIM_ME_PATH, SCOPE_ALIASES, SESSION_LIFETIME_MINUTES, TOKEN_ENDPOINT_PATH, isForbiddenScope, normalizeScope } from './schedulesOauth.ts'

const forbids = (scope: string) => FORBIDDEN_SCOPES.some((f) => scope === f || scope.startsWith(`${f}.`) || scope.startsWith(`${f}:`))

test('OFFLINE_SCOPES is the exact allowlist of §15.4 and shares nothing with the forbidden set', () => {
  assert.deepEqual([...OFFLINE_SCOPES].sort(), ['ai-gateway', 'genie', 'iam.current-user:read', 'model-serving', 'sql', 'vector-search'])
  for (const s of OFFLINE_SCOPES) assert.equal(forbids(s), false, `${s} must not be forbidden`)
  for (const s of BASE_SCOPES) assert.equal(forbids(s), false)
  assert.deepEqual([...BASE_SCOPES], ['openid', 'email', 'offline_access'])
})

test('FORBIDDEN_SCOPES names every scope that can write or run code as the user (D-3)', () => {
  for (const s of ['all-apis', 'jobs', 'workspace', 'sandbox', 'files', 'apps', 'clusters', 'pipelines', 'postgres']) assert.ok(FORBIDDEN_SCOPES.includes(s), s)
  assert.ok(Object.isFrozen(FORBIDDEN_SCOPES) && Object.isFrozen(OFFLINE_SCOPES) && Object.isFrozen(BASE_SCOPES))
})

test('the endpoint paths are paths, not URLs: the host comes from the deployment', () => {
  for (const p of [TOKEN_ENDPOINT_PATH, AUTHORIZE_ENDPOINT_PATH, SCIM_ME_PATH]) assert.match(p, /^\/[a-zA-Z0-9/._-]+$/)
  assert.equal(TOKEN_ENDPOINT_PATH, '/oidc/v1/token')
})

test('the lifetime constants are the live ones (Q-l, Q-s): refresh 90 d sliding, absolute session 365 d, the banner 30 d before', () => {
  assert.equal(REFRESH_TTL_MINUTES, 129600)
  assert.equal(SESSION_LIFETIME_MINUTES, 525600)
  assert.equal(EXPIRING_WINDOW_DAYS, 30)
})

test('SCOPE_ALIASES maps the other vocabulary onto the canonical list, for COMPARISON only: every target is canonical and no alias is itself an offline scope', () => {
  for (const [alias, canonical] of Object.entries(SCOPE_ALIASES)) {
    assert.ok(OFFLINE_SCOPES.includes(canonical), `${alias} -> ${canonical}`)
    assert.ok(!OFFLINE_SCOPES.includes(alias))
    assert.equal(forbids(alias), false, `${alias} must not smuggle a forbidden scope`)
  }
  assert.equal(SCOPE_ALIASES['serving.serving-endpoints'], 'model-serving')
})

// ---- sched-g-t6: the deploy scripts carry exactly these constants (design §15.4, §15.19 lint) ----------------------------------------------------------
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
function shScopes(): string[] {
  const m = /^SCOPES=\(([^)]*)\)/m.exec(read('scripts/schedules-oauth.sh'))
  if (!m) throw new Error('scripts/schedules-oauth.sh must declare SCOPES=( ... )')
  return (m[1] ?? '').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
}
function ps1Scopes(): string[] {
  const m = /^\$Scopes\s*=\s*@\(([^)]*)\)/m.exec(read('scripts/schedules-oauth.ps1'))
  if (!m) throw new Error('scripts/schedules-oauth.ps1 must declare $Scopes = @( ... )')
  return [...(m[1] ?? '').matchAll(/'([^']+)'/g)].map((x) => String(x[1]))
}
function bundleScopes(): string[] {
  const yml = read('databricks.yml')
  const start = yml.indexOf('user_api_scopes:')
  const end = yml.indexOf('resources:', start)
  return yml.slice(start, end).split('\n').map((l) => l.replace(/#.*/, '').trim()).filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim())
}
const sorted = (a: readonly string[]) => [...a].sort()

test('the forbidden set refuses all-apis, jobs*, workspace*, sandbox, apps, clusters*, pipelines*, files*, postgres', () => {
  for (const s of ['all-apis', 'jobs', 'jobs.jobs', 'workspace', 'workspace.workspace', 'sandbox', 'apps', 'clusters', 'pipelines.pipelines', 'files', 'files.files', 'postgres']) assert.equal(isForbiddenScope(s), true, s)
  for (const s of ['sql', 'genie', 'ai-gateway', 'jobsearch-not-a-real-scope']) assert.equal(isForbiddenScope(s), false, s)
})

test('scripts/schedules-oauth.sh and .ps1 carry exactly OFFLINE_SCOPES ∪ BASE_SCOPES', () => {
  const want = sorted([...OFFLINE_SCOPES, ...BASE_SCOPES])
  assert.deepEqual(sorted(shScopes()), want)
  assert.deepEqual(sorted(ps1Scopes()), want)
})

test('OFFLINE_SCOPES is a subset of the bundle user_api_scopes (plus the implicit identity scope), after the alias map', () => {
  const have = new Set([...bundleScopes(), 'iam.current-user:read'].map(normalizeScope))
  for (const s of OFFLINE_SCOPES) assert.ok(have.has(s), `${s} is not in databricks.yml user_api_scopes (after the alias map)`)
})

test('scripts/schedules-oauth.sh and .ps1 carry the policy numbers of the constants (lint)', () => {
  for (const [name, text] of [['sh', read('scripts/schedules-oauth.sh')], ['ps1', read('scripts/schedules-oauth.ps1')]] as const) {
    assert.match(text, new RegExp(`\\b${REFRESH_TTL_MINUTES}\\b`), `${name}: refresh TTL`)
    assert.match(text, new RegExp(`\\b${SESSION_LIFETIME_MINUTES}\\b`), `${name}: absolute session lifetime`)
    assert.match(text, /absolute_session_lifetime_in_minutes/, `${name}: the absolute lifetime is part of the policy`)
  }
})

test('normalizeScope maps the bundle vocabulary onto the canonical one', () => {
  assert.equal(normalizeScope('serving.serving-endpoints'), 'model-serving')
  assert.equal(normalizeScope('vectorsearch.vector-search-indexes'), 'vector-search')
  assert.equal(normalizeScope('dashboards.genie'), 'genie')
  assert.equal(normalizeScope('sql'), 'sql')
})
