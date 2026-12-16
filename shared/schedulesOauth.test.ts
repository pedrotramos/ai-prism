// The offline grant's constants (sched-g-t2, design-schedules-jobs.md §15.4, D-3): the scope allowlist is an invariant, so it is tested as one.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { AUTHORIZE_ENDPOINT_PATH, BASE_SCOPES, FORBIDDEN_SCOPES, OFFLINE_SCOPES, SCIM_ME_PATH, isForbiddenScope, TOKEN_ENDPOINT_PATH } from './schedulesOauth.ts'

const forbids = isForbiddenScope

test('OFFLINE_SCOPES is the exact allowlist of §15.4 and shares nothing with the forbidden set', () => {
  assert.deepEqual([...OFFLINE_SCOPES].sort(), ['ai-gateway', 'dashboards.genie', 'genie', 'iam.current-user:read', 'serving.serving-endpoints', 'sql', 'vectorsearch.vector-search-endpoints', 'vectorsearch.vector-search-indexes'])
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

// ---- sched-g-t6: the deploy scripts carry exactly these scopes (design §15.4 lint) ----------------------------------------------------------------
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

test('OFFLINE_SCOPES is a subset of the bundle user_api_scopes (plus the implicit identity scope)', () => {
  const have = new Set([...bundleScopes(), 'iam.current-user:read'])
  for (const s of OFFLINE_SCOPES) assert.ok(have.has(s), `${s} is not in databricks.yml user_api_scopes`)
})
