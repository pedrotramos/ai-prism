import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'

const markerDir = path.resolve('client/e2e/.output/qa-ci3-state')
const ready = path.join(markerDir, 'ready')
const posted = path.join(markerDir, 'posted')
const marker = 'https://qa-ci3-cross-spec.invalid'

test('fixture CSP reports stay isolated by spec', async ({ request }) => {
  const workers = test.info().config.workers
  await request.post('/__fixtures/csp-reports/reset')
  rmSync(markerDir, { recursive: true, force: true })
  mkdirSync(markerDir, { recursive: true })

  if (workers > 1) {
    writeFileSync(ready, 'reader ready')
    await expect.poll(() => existsSync(posted), { timeout: 10_000 }).toBe(true)
  }

  const reports = await (await request.get('/__fixtures/csp-reports')).json()
  expect(reports.filter((report) => report.blocked === marker)).toEqual([])
})
