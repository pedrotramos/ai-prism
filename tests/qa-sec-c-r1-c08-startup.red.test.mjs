import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('C-08 explicit TLS opt-out warns during process boot before any database connection', () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('../server/db/pool.ts')"], {
    cwd: root,
    env: { PATH: process.env.PATH || '', PGSSLMODE: 'require', PGSSL_ALLOW_UNVERIFIED: '1' },
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout + child.stderr, /Postgres TLS is encrypted but the server certificate is NOT verified/)
})
