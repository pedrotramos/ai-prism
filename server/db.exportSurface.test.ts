// RS-9: server/db.ts is being split into server/db/<feature>.ts behind a
// temporary barrel. The runtime export surface must stay exactly what it was
// before the cut (the snapshot was taken on the pre-split file).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('server/db.ts export surface equals the pre-split snapshot', async () => {
  const expected = JSON.parse(readFileSync(new URL('./db.exportSurface.snapshot.json', import.meta.url), 'utf8'))
  const actual = Object.keys(await import('./db.ts')).sort()
  assert.deepEqual(actual, expected)
})
