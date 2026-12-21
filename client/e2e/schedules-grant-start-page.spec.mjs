// sched-k4: when the authorization cannot start (the key store is unreachable, the integration is not configured), the popup's top-level navigation lands on a small page in
// the user's language that says what happened, says "try again in a moment" when it is retryable, tells the opener and closes itself (or offers the way back), instead of raw
// JSON. This spec runs the REAL route behind a tiny server of its own (no fixture server, no database) and opens the page in a browser: pt, light and dark.
// Screenshots when SCHED_K4_SHOTS_DIR is set.   E2E_PORT=<free port, never 4173> CI=1 npx playwright test client/e2e/schedules-grant-start-page.spec.mjs
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import express from 'express'
import { authed } from '../../server/routes/authed.ts'
import registerScheduleGrantRoutes from '../../server/domains/schedules/routes/schedulesGrant.ts'
import { OfflineGrantError } from '../../server/domains/schedules/offlineGrant.ts'

const SHOTS = process.env.SCHED_K4_SHOTS_DIR || ''
const LEAK = 'https://secret-host.example/path?token=dapiSECRET0123456789'

let server
let base
test.beforeAll(async () => {
  const app = express()
  const fail = (code) => async () => Promise.reject(Object.assign(new OfflineGrantError(code), { message: LEAK }))
  const grantFor = (code) => ({ begin: fail(code), complete: async () => ({ ok: true, mode: 'popup', returnTo: null }), mint: async () => Promise.reject(new Error('no')), keepAlive: async () => Promise.reject(new Error('no')), counters: () => ({ possibleReuse: 0, ambiguousRetry: 0 }), state: async () => ({ state: 'none', capability: 'ok' }), revoke: async () => {} })
  const auth = (req, _res, next) => {
    authed(req).email = 'ana@example.com'
    authed(req).token = 'fake'
    next()
  }
  for (const code of ['key_unavailable', 'oauth_not_configured']) {
    const sub = express()
    registerScheduleGrantRoutes(sub, { auth, grant: grantFor(code), env: { SCHEDULES_ENABLED: '1' }, envelopeEnabled: () => true, envelopeGate: async () => true })
    app.use(`/${code}`, sub)
  }
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  base = `http://127.0.0.1:${server.address().port}`
})
test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

const CASES = [
  { code: 'key_unavailable', text: /Tente novamente em instantes/ },
  { code: 'oauth_not_configured', text: /Não foi possível concluir a autorização/ },
]

for (const theme of ['light', 'dark']) {
  for (const { code, text } of CASES) {
    test(`start failure page (${code}, pt, ${theme}): the words, the way back, no cause`, async ({ browser }) => {
      const ctx = await browser.newContext({ locale: 'pt-BR', colorScheme: theme, viewport: { width: 520, height: 360 } })
      const page = await ctx.newPage()
      const res = await page.goto(`${base}/${code}/api/schedules/grant/start?mode=popup&tab=tab_1234abcd`)
      expect(res.status()).toBe(503)
      await expect(page.locator('html')).toHaveAttribute('lang', 'pt')
      await expect(page.locator('#m')).toHaveText(text)
      // the page closes itself when it can; a window that cannot close offers the way back after a moment
      await expect(page.getByRole('link', { name: 'Voltar ao AI Prism' })).toBeVisible()
      const body = await page.content()
      expect(body).not.toContain('secret-host')
      expect(body).not.toContain('dapiSECRET')
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        await page.screenshot({ path: `${SHOTS}/start-failure-page-${code.replace(/_/g, '-')}-${theme}-pt.png` })
      }
      await ctx.close()
    })
  }
}
