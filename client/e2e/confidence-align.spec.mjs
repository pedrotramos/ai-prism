// Confidence card alignment (v2-scope item 5): the gauge icon, the title and the 3-step meter share one
// row and one vertical axis. The pixel check compares the centers of the icon, the title's FIRST LINE and
// the meter, in light and dark, at a desktop and a mobile width, with a short and a long (wrapping) title.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model

const SHORT = 'Palmeiras: 19 rodadas na liderança'
const LONG =
  'Palmeiras: 19 rodadas na liderança do campeonato contando apenas a fase de pontos corridos e ignorando as rodadas adiadas por decisão da federação'
const row = (id, label) => ({
  id: String(id), role: 'assistant', content: 'Restam {{unc:u1|valor}} em aberto.\n\n{{block:0}}', attachments: null, model: MODEL,
  prompt_tokens: 1, completion_tokens: 1, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z', media_processing: null,
  intent_classify: null, reasoning: null, sources: [],
  blocks: [{ type: 'uncertainty', items: [{ id: 'u1', label, reason: 'Contagem minha, feita a partir de uma única fonte. Não consegui abrir a página original para conferir.', confidence: 'medium', sources: [] }] }],
})

const VARIANTS = [
  { theme: 'dark', mobile: false },
  { theme: 'light', mobile: false },
  { theme: 'dark', mobile: true },
  { theme: 'light', mobile: true },
]

for (const v of VARIANTS) {
  for (const [name, label] of [['short', SHORT], ['long', LONG]]) {
    test(`confidence card: icon, title first line and meter share one axis (${v.theme}, ${v.mobile ? 'mobile' : 'desktop'}, ${name} title)`, async ({ browser }) => {
      const ctx = await newVariantContext(browser, v)
      const page = await ctx.newPage()
      const body = sessionBody(ids.s3)
      body.messages = [body.messages[0], row(9100, label)]
      await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
      await page.goto(`/#/chat/${ids.s3}`)
      const card = page.locator('[data-uncertainty-card]')
      await expect(card).toBeVisible()
      const m = await card.evaluate((el) => {
        const mid = (r) => r.top + r.height / 2
        const ico = el.querySelector('.conf-ico svg').getBoundingClientRect()
        const meter = el.querySelector('.conf-meter').getBoundingClientRect()
        const title = el.querySelector('.conf-title')
        const range = document.createRange()
        range.selectNodeContents(title)
        const first = range.getClientRects()[0]
        return { ico: mid(ico), title: mid(first), meter: mid(meter), lines: range.getClientRects().length, titleBottom: title.getBoundingClientRect().bottom, reasonTop: el.querySelector('.conf-reason').getBoundingClientRect().top, cardRight: el.getBoundingClientRect().right, meterRight: meter.right }
      })
      if (process.env.CONF_SHOTS) await card.screenshot({ path: `${process.env.CONF_SHOTS}/${v.theme}-${v.mobile ? "mobile" : "desktop"}-${name}.png` })
      expect(Math.abs(m.ico - m.title)).toBeLessThanOrEqual(1)
      expect(Math.abs(m.meter - m.title)).toBeLessThanOrEqual(1)
      expect(m.meterRight).toBeLessThanOrEqual(m.cardRight)
      expect(m.reasonTop).toBeGreaterThanOrEqual(m.titleBottom - 1)
      if (name === 'long' && v.mobile) expect(m.lines).toBeGreaterThan(1)
      await ctx.close()
    })
  }
}
