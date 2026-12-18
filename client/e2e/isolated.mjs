// `test` for specs that READ the fixture server's process-wide state (/__fixtures/misses,
// /__fixtures/csp-reports, /__fixtures/mcp-app-calls). Files run in parallel workers against one
// shared server, so a spec that read those lists would also see every other spec's entries.
// Here each worker gets its own fixture server and `baseURL` (and so `browser.newContext()`,
// `page.request`, `request`) points at it: the lists then hold only this worker's traffic, and
// the tests inside a worker run one at a time, as before.
//
//   import { test, expect } from './isolated.mjs'   // instead of '@playwright/test'
//
// guard: isolation.spec.mjs fails when a spec reads /__fixtures/* without importing this file.
import { test as base, expect } from '@playwright/test'
import { startFixtureServer } from './fixture-server.mjs'

export const test = base.extend({
  ownFixtureServer: [
    async ({}, use) => {
      const server = await startFixtureServer({ port: 0 })
      await use(server)
      await server.close()
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ ownFixtureServer }, use) => use(ownFixtureServer.url),
})

export { expect }
