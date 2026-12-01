import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from '@playwright/test'

const markerDir = path.resolve('client/e2e/.output/qa-ci3-state')
const ready = path.join(markerDir, 'ready')
const posted = path.join(markerDir, 'posted')

test('another spec records a CSP report during the reader window', async ({ request }) => {
  test.skip(test.info().config.workers <= 1, 'serial config has no parallel reader window')
  await expect.poll(() => existsSync(ready), { timeout: 10_000 }).toBe(true)
  await request.post('/api/csp-report', {
    data: {
      'csp-report': {
        'violated-directive': 'script-src',
        'blocked-uri': 'https://qa-ci3-cross-spec.invalid/script.js',
        'disposition': 'enforce',
      },
    },
  })
  writeFileSync(posted, 'writer done')
})
