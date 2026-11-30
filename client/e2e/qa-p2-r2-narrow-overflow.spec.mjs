import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const model = sessionBody(ids.s1).messages[1].model

for (const width of [640, 480]) {
  test(`three sources at ${width}px keep controls when the measured cards overflow`, async ({ browser }) => {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    const body = sessionBody(ids.s3)
    body.messages = [
      body.messages[0],
      {
        id: '9399',
        role: 'assistant',
        content: 'Response with sources.',
        attachments: null,
        model,
        prompt_tokens: 1,
        completion_tokens: 1,
        blocks: null,
        tool_calls: null,
        created_at: '2026-11-17T07:09:00.000Z',
        media_processing: null,
        intent_classify: null,
        reasoning: null,
        sources: Array.from({ length: 3 }, (_, i) => ({
          id: `R${i + 1}`,
          n: i + 1,
          kind: 'document',
          title: `Documento ${i + 1}.pdf`,
          page: String(i + 1),
          toolCallId: `r${i + 1}`,
        })),
      },
    ]
    await page.route(`**/api/sessions/${ids.s3}/messages`, (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    )
    await page.goto(`/#/chat/${ids.s3}`)

    const carousel = page.getByRole('region', { name: 'Sources' }).locator('[data-src-carousel]')
    const list = carousel.locator('[role="list"]')
    await expect(list).toBeVisible()
    await carousel.evaluate((el, w) => {
      el.style.width = `${w}px`
    }, width)
    await expect.poll(() => list.getAttribute('data-fit')).toBe(width === 480 ? '1' : '2')
    await expect.poll(() => list.evaluate((el) => el.scrollWidth > el.clientWidth + 1)).toBe(true)
    await expect(carousel.locator('.src-nav')).toHaveCount(2)
    await ctx.close()
  })
}
