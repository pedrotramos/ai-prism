// Guard for parallel workers (ci-e2e-timeout): the fixture server keeps process-wide lists
// (/__fixtures/misses, csp-reports, mcp-app-calls). A spec that reads them must run on its own
// per-worker server (./isolated.mjs), or it would see other files' entries.
// Deterministic: no timing, no cross-file scheduling.
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { request as pwRequest } from '@playwright/test'
import { test, expect } from './isolated.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const MARKER = 'https://isolation-guard.invalid'

test('a CSP report posted to the shared server is invisible on the isolated one', async ({ baseURL }, testInfo) => {
  const shared = testInfo.project.use.baseURL
  expect(baseURL, 'the isolated fixture must not be the shared server').not.toBe(shared)
  const writer = await pwRequest.newContext({ baseURL: shared })
  const reader = await pwRequest.newContext({ baseURL })
  try {
    await reader.post('/__fixtures/csp-reports/reset')
    await writer.post('/api/csp-report', {
      data: { 'csp-report': { 'violated-directive': 'script-src', 'blocked-uri': `${MARKER}/s.js`, disposition: 'enforce' } },
    })
    expect((await (await writer.get('/__fixtures/csp-reports')).json()).some((r) => r.blocked === MARKER), 'the shared server got it').toBe(true)
    expect((await (await reader.get('/__fixtures/csp-reports')).json()).filter((r) => r.blocked === MARKER)).toEqual([])
    // the shared server's misses are not the isolated one's either
    const probe = `/api/isolation-guard-${Date.now()}`
    await writer.get(probe)
    const keys = (rows) => rows.map((m) => m.key)
    expect(keys(await (await writer.get('/__fixtures/misses')).json()).some((k) => k.includes(probe)), 'the shared server logged the miss').toBe(true)
    expect(keys(await (await reader.get('/__fixtures/misses')).json()).filter((k) => k.includes(probe))).toEqual([])
  } finally {
    await writer.post('/__fixtures/csp-reports/reset')
    await writer.dispose()
    await reader.dispose()
  }
})

test('every spec that reads /__fixtures/ state imports the isolated test', () => {
  const offenders = readdirSync(HERE)
    .filter((f) => f.endsWith('.spec.mjs') && f !== 'isolation.spec.mjs')
    .filter((f) => {
      const src = readFileSync(path.join(HERE, f), 'utf8')
      const reads = /\/__fixtures\/(misses|csp-reports|mcp-app-calls)/.test(src)
      return reads && !/from '\.\/isolated\.mjs'/.test(src)
    })
  expect(offenders, 'import { test } from "./isolated.mjs" in these specs').toEqual([])
})
