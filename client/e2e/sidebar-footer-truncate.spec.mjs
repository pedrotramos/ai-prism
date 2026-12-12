// Sidebar footer: the account email and the "Powered by" credit stay on ONE line
// at the expanded drawer width (w-64) in pt, en and es; too-long text truncates
// with an ellipsis instead of wrapping, and the full text stays reachable.
import { test, expect } from '@playwright/test'
import { loadFixtures, contextOptions, FETCH_SHIM } from './lib.mjs'
import { mkdirSync } from 'node:fs'

const fx = loadFixtures()
// no dot/underscore in the local part => no derived first name: the email IS the name line (the reported case)
const LONG_EMAIL = 'qa-admin-very-long-address@integration.invalid'
// a dotted local part derives a name, so the email gets its own caption line under it
const NAMED_EMAIL = 'qa.admin-very-long-address@integration.invalid'
const LONG_CREDIT = 'Powered by a very long custom credit text that must never wrap onto a second line'
const SHOTS = process.env.SIDEBAR_SHOTS_DIR || ''

const LOCALES = [
  ['pt', 'pt-BR'],
  ['en', 'en-US'],
  ['es', 'es-ES'],
]

async function open(browser, baseURL, { locale, theme, branding, email = LONG_EMAIL }) {
  const ctx = await browser.newContext({ ...contextOptions({ theme, locale }), viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript((th) => localStorage.setItem('prism-theme', th), theme)
  await ctx.addInitScript(FETCH_SHIM)
  const page = await ctx.newPage()
  await page.route('**/api/me', (r) => r.fulfill({ json: { email, isAdmin: true, isOwner: true } }))
  if (branding) {
    const body = JSON.parse(fx.routes['GET /api/branding'].body)
    body.branding = { ...body.branding, enabled: true, ...branding }
    await page.route('**/api/branding', (r) => r.fulfill({ json: body }))
  }
  await page.goto(`${baseURL}/`)
  await expect(page.locator('#app-sidebar [data-testid="sidebar-account"]')).toBeVisible()
  return { ctx, page }
}

// one rendered line: height <= line-height (+ rounding) and nothing wider than its box
async function expectOneLine(loc) {
  await expect(loc).toBeVisible()
  const m = await loc.evaluate((el) => {
    const cs = getComputedStyle(el)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2
    return { h: el.getBoundingClientRect().height, lh, wrap: cs.whiteSpace, ov: cs.textOverflow }
  })
  expect(m.h, `height ${m.h} vs line-height ${m.lh}`).toBeLessThanOrEqual(m.lh + 1.5)
  return m
}

for (const theme of ['light', 'dark']) {
  for (const [lang, locale] of LOCALES) {
    test(`footer email and credit are single-line at 1280 (${lang}, ${theme})`, async ({ browser, baseURL }) => {
      const { ctx, page } = await open(browser, baseURL, { locale, theme })
      const name = page.getByTestId('sidebar-account-name')
      const m = await expectOneLine(name)
      expect(m.ov).toBe('ellipsis')
      await expect(name).toHaveText(LONG_EMAIL)
      // the account button must not outgrow the drawer
      const trigger = page.getByTestId('sidebar-account')
      const [tw, sw] = await Promise.all([
        trigger.evaluate((el) => el.scrollWidth - el.clientWidth),
        page.locator('#app-sidebar').evaluate((el) => el.clientWidth),
      ])
      expect(tw).toBeLessThanOrEqual(0)
      expect(sw).toBeGreaterThan(0)
      // full address stays reachable on hover / to assistive tech
      await expect(trigger.locator('[title="' + LONG_EMAIL + '"]').first()).toHaveCount(1)

      const credit = page.locator('#app-sidebar a[href*="databricks.com/product"]')
      const text = credit.getByTestId('sidebar-powered-by-text')
      await expectOneLine(text)
      await expect(text).toHaveText('Powered by Databricks Unity Gateway')
      // the stock credit fits whole at w-64: no ellipsis needed
      expect(await text.evaluate((el) => el.scrollWidth - el.clientWidth), 'default credit is clipped').toBeLessThanOrEqual(0)

      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true })
        const footer = credit.locator('xpath=ancestor::div[1]')
        await footer.screenshot({ path: `${SHOTS}/footer-${lang}-${theme}.png` })
      }
      await ctx.close()
    })
  }
}

test('with a derived first name the email caption line is single-line too', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, { locale: 'en-US', theme: 'dark', email: NAMED_EMAIL })
  const email = page.getByTestId('sidebar-account-email')
  const m = await expectOneLine(email)
  expect(m.ov).toBe('ellipsis')
  await expectOneLine(page.getByTestId('sidebar-account-name'))
  await expect(email).toHaveAttribute('title', NAMED_EMAIL)
  expect(await page.getByTestId('sidebar-account').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await ctx.close()
})

test('a long custom credit text truncates with an ellipsis and a title', async ({ browser, baseURL }) => {
  const { ctx, page } = await open(browser, baseURL, {
    locale: 'en-US',
    theme: 'dark',
    branding: { poweredByText: LONG_CREDIT, hidePoweredBy: false },
  })
  const credit = page.locator('#app-sidebar a[href*="databricks.com/product"]')
  await expectOneLine(credit.locator('[data-testid="sidebar-powered-by-text"]'))
  await expect(credit).toHaveAttribute('title', LONG_CREDIT)
  expect(await credit.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  if (SHOTS) await credit.locator('xpath=ancestor::div[1]').screenshot({ path: `${SHOTS}/footer-custom-long-dark.png` })
  await ctx.close()
})
