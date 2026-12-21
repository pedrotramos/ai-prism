// The capability-off matrix (D60.4), the part T7 can prove on its own: in each of the five configurations capability() answers without
// throwing and without a single network call, the shipped state has both features unsupported, and nothing on the login or chat path
// depends on the capability module (so none of its failures can reach them). The schedule and budget rows of the matrix are proven by
// T5/T9/B2 against the same predicate; the browser rows are in client/e2e/capability-off.spec.mjs.
//
//   node --test server/domains/mcp/oauthConnection.matrix.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createOauthConnection } from './oauthConnection.ts'
import type { OauthConnectionDeps } from './oauthConnection.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// the walk covers all of server/ (the capability must stay unimported outside the allowed files), not just this domain dir
const SERVER_ROOT = path.resolve(HERE, '..', '..')
const KEY = Buffer.alloc(32, 3).toString('base64')
const FULL = { OAUTH_CONNECTION_CLIENT_ID: 'id', DATABRICKS_HOST: 'https://adb-1.example.net', A2A_OAUTH_REDIRECT_BASE: 'https://app.example.com' }
const ON = { enabled: true, features: { offlineSchedules: true, budgetUsage: true } }
const NOW = Date.UTC(2026, 11, 6)

const configs: Record<string, Partial<OauthConnectionDeps>> = {
  'a: nothing configured, no key': { env: {}, readSettings: async () => ({ enabled: false, features: { offlineSchedules: false, budgetUsage: false } }) },
  'b: enabled with no env': { env: {} },
  'c: configured, the token endpoint answered 500': { readHealth: async () => ({ lastOkAt: null, lastErrorAt: NOW - 1000, lastErrorCode: 'http_5xx' }) },
  'd: configured, the token endpoint timed out': { readHealth: async () => ({ lastOkAt: null, lastErrorAt: NOW - 1000, lastErrorCode: 'timeout' }) },
  'e: configured, the grant is refused': { readHealth: async () => ({ lastOkAt: NOW - 1000, lastErrorAt: null, lastErrorCode: null }), readGrant: async () => ({ state: 'refused', code: 'invalid_grant', scopes: [] }) },
}

for (const [name, over] of Object.entries(configs)) {
  for (const supported of [{ offlineSchedules: false, budgetUsage: false }, { offlineSchedules: true, budgetUsage: true }]) {
    test(`matrix ${name}, supported=${supported.offlineSchedules}: capability() answers, no network, no feature available`, async () => {
      let fetches = 0
      const oc = createOauthConnection({
        env: FULL,
        supported,
        readSettings: async () => ON,
        readHealth: async () => ({ lastOkAt: null, lastErrorAt: null, lastErrorCode: null }),
        readGrant: async () => null,
        report: async () => {},
        fetch: (async () => (fetches++, new Response('{}'))) as typeof fetch,
        now: () => NOW,
        ...over,
      })
      const v = await oc.capability('ana@example.com')
      assert.equal(fetches, 0)
      assert.equal(v.features.offline_schedules.available, false)
      assert.equal(v.features.budget_usage.available, false)
      assert.notEqual(v.features.offline_schedules.reason, 'ok')
    })
  }
}

test('the login and chat paths do not import the capability: /api/me, auth, the turn routes and the db pool cannot depend on it', () => {
  const allowed = new Set(['domains/mcp/oauthConnection.ts', 'domains/mcp/oauthConnection.test.ts', 'domains/mcp/oauthConnection.matrix.test.ts', 'domains/mcp/routes/oauthConnection.ts', 'domains/mcp/routes/oauthConnection.test.ts', 'db/oauthConnection.ts', 'db/oauthConnection.rls.test.ts'])
  const offenders: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(p)
      } else if (/\.(ts|js|mjs)$/.test(e.name)) {
        const rel = path.relative(SERVER_ROOT, p)
        if (allowed.has(rel)) continue
        if (/from ['"][^'"]*(\/|^)oauthConnection(\.ts|\.js)?['"]/.test(fs.readFileSync(p, 'utf8'))) offenders.push(rel)
      }
    }
  }
  walk(SERVER_ROOT)
  // index.js registers the routes; that is the only wiring allowed
  assert.deepEqual(offenders.filter((f) => f !== 'index.js'), [], 'only the routes (and later T5/T9/B2) import the capability')
})
