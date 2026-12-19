// RS-1: the mounted route table of server/index.ts is byte-identical to the one taken from
// server/index.js before the entry points moved to TypeScript (tests/fixtures/routeTable.snapshot.txt,
// generated from the base commit). Order matters: the `routes` list order is the mount order.
// Regenerate only on a deliberate route change: UPDATE_ROUTE_SNAPSHOT=1 node tests/routeTable.snapshot.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dumpRouteTable } from './helpers/routeTableDump.mjs'

process.env.APPKIT_BOOT = '1' // importing the entry must not bind :8000
process.env.LOCAL_DEV_MODE = '1'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'routeTable.snapshot.txt')
const { app } = await import('../server/index.ts')

test('the mounted route table matches the snapshot taken from the base, in order', () => {
  const actual = dumpRouteTable(app)
  if (process.env.UPDATE_ROUTE_SNAPSHOT === '1') writeFileSync(FIXTURE, actual)
  assert.equal(actual, readFileSync(FIXTURE, 'utf8'))
})
