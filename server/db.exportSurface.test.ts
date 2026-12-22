// RS-9/RS-15: server/db.ts was split into server/db/<feature>.ts and the barrel is
// gone. The union of the runtime exports of those files must stay exactly what the
// barrel exported (the snapshot was taken on the pre-split file), so no export is lost.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The barrel re-exported only these names from pool.ts (the rest of pool.ts, withClient included, was never public).
const POOL_EXPORTED_BY_BARREL = [
  'APP_SCHEMA', 'APP_SEARCH_PATH', 'appServiceToken', 'PG_POOL_IDLE_TIMEOUT_DEFAULT_MS', 'pgPoolIdleTimeoutMs',
  'pgSslOptions', 'warnIfUnverifiedTls', 'rememberGrantsCaller', 'runAppGrantsFromApp', 'withSchemaClient', 'withTx',
]
const FILES = [
  'lifecycle', 'genieSeed', 'chartCandidates', 'sessions', 'search', 'messages', 'deckTemplates',
  'admins', 'modelOverrides', 'usageLedger', 'mcpConnections', 'skills', 'decks', 'spreadsheets',
  'documents', 'images', 'toolPolicy', 'mcpCatalog',
]

test('the union of the server/db/<feature>.ts exports equals the pre-split barrel snapshot', async () => {
  const expected = JSON.parse(readFileSync(new URL('./db.exportSurface.snapshot.json', import.meta.url), 'utf8'))
  const pool = await import('./db/pool.ts')
  for (const n of POOL_EXPORTED_BY_BARREL) assert.ok(n in pool, `pool.ts lost ${n}`)
  const names: string[] = [...POOL_EXPORTED_BY_BARREL]
  for (const f of FILES) names.push(...Object.keys(await import(`./db/${f}.ts`)))
  assert.equal(new Set(names).size, names.length, 'an export name is defined by two db files')
  assert.deepEqual([...names].sort(), expected)
})

test('server/db.ts (the barrel) is gone', () => {
  assert.throws(() => readFileSync(new URL('./db.ts', import.meta.url)), { code: 'ENOENT' })
})

// Type exports are erased at runtime, so Object.keys above cannot see them. The old barrel also exported
// these two types; `npm run typecheck` fails here if either stops being exported.
import type { StudioSource, StudioWriteOpts } from './db/_internal.ts'
test('the studio write types the barrel exported are still exported (checked by tsc)', () => {
  const source: StudioSource = 'studio_ai'
  const opts: StudioWriteOpts = { source }
  assert.equal(opts.source, 'studio_ai')
})
