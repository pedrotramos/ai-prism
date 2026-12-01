import { test, expect } from '@playwright/test'
import { newVariantContext, SCREENS, loadFixtures } from './lib.mjs'

const { ids } = loadFixtures()

// The per-chat skills settings (skillModes) are creator-only on the server (a live manager gets 403 not_owner), so the picker is enabled
// for the chat's creator only: not for a live viewer, editor or manager.
async function openWith(browser, baseURL, share) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route(new RegExp(`/api/sessions/${ids.s1}(\\?.*)?$`), (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    return route.fulfill({
      json: {
        session: { id: String(ids.s1), owner_email: 'ana.lima@example.com', share },
        role: null,
        share,
        busy: null,
      },
    })
  })
  await page.route('**/api/skills*', (route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('sessionId') !== String(ids.s1)) return route.fallback()
    return route.fulfill({
      json: {
        skills: [],
        uc: [
          {
            id: 7001,
            skillName: 'review_demo',
            title: 'Review demo skill',
            access: 'ok',
            mode: 'auto',
            sessionMode: null,
            effective: 'auto',
            capped: false,
            changed: false,
          },
        ],
        isAdmin: false,
      },
    })
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
  return { ctx, page }
}
const picker = (page) => page.getByRole('button', { name: 'Unity Catalog skills in this chat' })

test('a live editor cannot open the per-chat Unity Catalog skills settings', async ({ browser, baseURL }) => {
  const { ctx, page } = await openWith(browser, baseURL, { mode: 'live', myRole: 'edit', owner: 'ana.lima@example.com' })
  await expect(picker(page)).toBeDisabled()
  await ctx.close()
})

test('a live manager cannot either (the server answers 403 not_owner for a non-creator)', async ({ browser, baseURL }) => {
  const { ctx, page } = await openWith(browser, baseURL, { mode: 'live', myRole: 'manage', owner: 'ana.lima@example.com' })
  await expect(picker(page)).toBeDisabled()
  await ctx.close()
})

test('the chat\'s creator keeps it, with or without live shares on the chat', async ({ browser, baseURL }) => {
  for (const share of [null, { mode: 'live', myRole: 'owner', recipients: 2 }]) {
    const { ctx, page } = await openWith(browser, baseURL, share)
    await expect(picker(page)).toBeEnabled()
    await ctx.close()
  }
})
