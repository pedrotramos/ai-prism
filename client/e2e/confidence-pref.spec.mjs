// "Show confidence level" preference (v2-scope item 5, AC4/AC5): default ON; OFF hides BOTH the dotted highlight and the confidence
// block, ON restores them without a reload; the card label follows the answer's language (pt answer under an English UI).
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model

const row = {
  id: '9100', role: 'assistant', content: 'O alvo do Itaú BBA aparece como {{unc:u1|185 mil / 195 mil}} em fontes diferentes.\n\n{{block:0}}',
  attachments: null, model: MODEL, prompt_tokens: 1, completion_tokens: 1, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z',
  media_processing: null, intent_classify: null, reasoning: null, sources: [],
  blocks: [{ type: 'uncertainty', items: [{ id: 'u1', label: 'Alvo do Itaú BBA para o Ibovespa', reason: 'Uma fonte indica 185 mil pontos e outra indica 195 mil. Não consegui abrir a matéria original para confirmar qual é a mais recente.', confidence: 'low', sources: [] }] }],
}

async function open(browser, saved) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const state = { showConfidence: saved }
  const puts = []
  await page.route('**/api/preferences', (r) => {
    if (r.request().method() === 'PUT') {
      const b = r.request().postDataJSON()
      puts.push(b)
      state.showConfidence = b.showConfidence
    }
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state) })
  })
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], row]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  return { ctx, page, puts }
}

const mark = (page) => page.locator('button[data-unc-mark]')
const card = (page) => page.locator('[data-uncertainty-card]')

test('default ON (server says showConfidence true): the highlight and the block show', async ({ browser }) => {
  const { ctx, page } = await open(browser, true)
  await expect(mark(page)).toHaveCount(1)
  await expect(card(page)).toBeVisible()
  await ctx.close()
})

test('a failing /api/preferences leaves the default ON', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/preferences', (r) => r.fulfill({ status: 500, body: '{}' }))
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], row]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  await expect(card(page)).toBeVisible()
  await expect(mark(page)).toHaveCount(1)
  await ctx.close()
})

test('saved OFF: neither the dotted highlight nor the block render; the value stays as plain text', async ({ browser }) => {
  const { ctx, page } = await open(browser, false)
  await expect(page.locator('[data-msg-role="assistant"] .prose-chat').first()).toContainText('185 mil / 195 mil')
  await expect(mark(page)).toHaveCount(0)
  await expect(card(page)).toHaveCount(0)
  await ctx.close()
})

test('the Settings toggle turns both off and on again without a reload, and is saved server-side', async ({ browser }) => {
  const { ctx, page, puts } = await open(browser, true)
  await expect(card(page)).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Preferences', exact: true }).first().click()
  const sw = page.getByRole('switch', { name: /Show confidence level/ })
  await expect(sw).toBeChecked()
  await sw.click()
  await expect(sw).not.toBeChecked()
  expect(puts).toEqual([{ showConfidence: false }])
  await page.keyboard.press('Escape')
  await expect(card(page)).toHaveCount(0)
  await expect(mark(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Preferences', exact: true }).first().click()
  await page.getByRole('switch', { name: /Show confidence level/ }).click()
  expect(puts).toEqual([{ showConfidence: false }, { showConfidence: true }])
  await page.keyboard.press('Escape')
  await expect(card(page)).toBeVisible()
  await expect(mark(page)).toHaveCount(1)
  await ctx.close()
})

test('AC5 a pt answer under an English UI: the card label is "Confiança: baixa."', async ({ browser }) => {
  const { ctx, page } = await open(browser, true)
  await expect(card(page).locator('.conf-title')).toHaveText('Confiança: baixa. Alvo do Itaú BBA para o Ibovespa')
  await expect(card(page).getByRole('img', { name: /Confiança baixa, 1 de 3/ })).toBeVisible()
  await ctx.close()
})

test('AC5 short card text inside a pt answer under an English UI still reads "Confiança: baixa."', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/preferences', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ showConfidence: true }) }))
  const short = { ...row, blocks: [{ type: 'uncertainty', items: [{ id: 'u1', label: 'Alvo', reason: 'Fonte única indisponível', confidence: 'low', sources: [] }] }] }
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], short]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  await expect(card(page).locator('.conf-title')).toHaveText('Confiança: baixa. Alvo')
  await ctx.close()
})

// evidence for the PR: CONF_SHOTS=<dir> writes the answer with the preference ON and OFF and the Settings row, light and dark
if (process.env.CONF_SHOTS) {
  for (const theme of ['light', 'dark']) {
    test(`screenshots (${theme})`, async ({ browser }) => {
      const ctx = await newVariantContext(browser, { theme, mobile: false })
      const page = await ctx.newPage()
      const state = { showConfidence: true }
      await page.route('**/api/preferences', (r) => {
        if (r.request().method() === 'PUT') state.showConfidence = r.request().postDataJSON().showConfidence
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(state) })
      })
      const body = sessionBody(ids.s3)
      body.messages = [body.messages[0], row]
      await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
      await page.goto(`/#/chat/${ids.s3}`)
      const msg = page.locator('[data-msg-role="assistant"]').first()
      await expect(card(page)).toBeVisible()
      await msg.screenshot({ path: `${process.env.CONF_SHOTS}/${theme}-on.png` })
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      await page.getByRole('button', { name: 'Preferences', exact: true }).first().click()
      const sw = page.getByRole('switch', { name: /Show confidence level/ })
      await sw.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${process.env.CONF_SHOTS}/${theme}-settings.png` })
      await sw.click()
      await page.keyboard.press('Escape')
      await expect(card(page)).toHaveCount(0)
      await msg.screenshot({ path: `${process.env.CONF_SHOTS}/${theme}-off.png` })
      await ctx.close()
    })
  }
}
