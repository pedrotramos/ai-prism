// Races between the boot GET /api/preferences and the user's own toggle.
//  1. the GET is still pending when the user turns the preference OFF: the late answer (stale `true`) must not undo it;
//  2. the same, but the PUT FAILS: the write never reached the server, so the pending GET is still the truth and must be applied
//     (the UI must not disagree with the saved value).
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, clickSettings } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model

const row = {
  id: '9100', role: 'assistant', content: 'Restam {{unc:u1|valor}} em aberto.\n\n{{block:0}}', attachments: null, model: MODEL,
  prompt_tokens: 1, completion_tokens: 1, tool_calls: null, created_at: '2026-11-17T07:09:00.000Z', media_processing: null,
  intent_classify: null, reasoning: null, sources: [],
  blocks: [{ type: 'uncertainty', items: [{ id: 'u1', label: 'Alvo', reason: 'Uma fonte indica um valor e outra indica outro. Não consegui confirmar.', confidence: 'low', sources: [] }] }],
}

/** Opens the chat with the boot GET held; `getBody` is what it answers once released, `putStatus` what the PUT answers. */
async function openWithHeldGet(browser, { getBody, putStatus, holdPut = false }) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const puts = []
  let releaseGet
  const held = new Promise((r) => (releaseGet = r))
  let releasePut
  const putHeld = holdPut ? new Promise((r) => (releasePut = r)) : null
  let getSeen
  const getArrived = new Promise((r) => (getSeen = r))
  await page.route('**/api/preferences', async (r) => {
    if (r.request().method() === 'PUT') {
      puts.push(r.request().postDataJSON())
      if (putHeld) await putHeld // the write answers only when the test says so
      return r.fulfill({ status: putStatus, contentType: 'application/json', body: JSON.stringify(putStatus === 200 ? r.request().postDataJSON() : { error: 'internal_error' }) })
    }
    getSeen()
    await held // the boot read is held until the user has toggled
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(getBody) })
  })
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], row]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  await getArrived
  await clickSettings(page)
  await page.getByRole('button', { name: 'Preferences', exact: true }).first().click()
  const sw = page.getByRole('switch', { name: /Show confidence level/ })
  await expect(sw).toBeChecked() // the default, while the read is pending
  /** Releases the held GET and waits until the page has really received and handled its answer (no fixed sleep). */
  const release = async () => {
    const answered = page.waitForResponse((res) => res.url().includes('/api/preferences') && res.request().method() === 'GET')
    releaseGet()
    await (await answered).body()
    // two frames: the fetch continuation and the state update it triggers have run
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  }
  return { ctx, page, sw, puts, release, releasePut: () => releasePut?.() }
}

test('a late boot GET (stale true) does not undo a toggle made while it was pending', async ({ browser }) => {
  const { ctx, page, sw, puts, release } = await openWithHeldGet(browser, { getBody: { showConfidence: true }, putStatus: 200 })
  await sw.click()
  await expect(sw).not.toBeChecked()
  await expect.poll(() => puts).toEqual([{ showConfidence: false }])
  await release()
  await expect(sw).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-uncertainty-card]')).toHaveCount(0)
  await ctx.close()
})

test('a FAILED PUT while the boot GET is pending: the GET answer (saved false) is still applied, the UI agrees with the saved value', async ({ browser }) => {
  const { ctx, page, sw, puts, release } = await openWithHeldGet(browser, { getBody: { showConfidence: false }, putStatus: 500 })
  await sw.click() // optimistic OFF; the write fails (the app then asks the server what is saved)
  await expect.poll(() => puts).toEqual([{ showConfidence: false }])
  await release() // the server says OFF: that is what is saved
  await expect(sw).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-uncertainty-card]')).toHaveCount(0)
  await ctx.close()
})

test('a failed PUT after the pending GET has already resolved applies the saved GET value (never the local previous default)', async ({ browser }) => {
  // saved = false, default = true: GET and PUT are both held; the user clicks OFF; the GET answers (false) while the PUT is pending;
  // then the PUT fails. The UI must show what the server holds (OFF), not the restored default (ON).
  const { ctx, page, sw, puts, release, releasePut } = await openWithHeldGet(browser, { getBody: { showConfidence: false }, putStatus: 500, holdPut: true })
  await sw.click()
  await expect(sw).not.toBeChecked()
  await expect.poll(() => puts).toEqual([{ showConfidence: false }])
  await release()
  await expect(sw).not.toBeChecked()
  releasePut() // the write fails
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  await expect(sw).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-uncertainty-card]')).toHaveCount(0)
  await ctx.close()
})

test('a failed PUT when the server holds ON: the refetch puts the switch back ON', async ({ browser }) => {
  // the saved value is true, the user turns OFF, the write fails: the switch must end ON, from the server's answer
  const { ctx, page, sw, puts, release, releasePut } = await openWithHeldGet(browser, { getBody: { showConfidence: true }, putStatus: 500, holdPut: true })
  await sw.click()
  await expect(sw).not.toBeChecked()
  await expect.poll(() => puts).toEqual([{ showConfidence: false }])
  await release() // stale-by-version: the boot answer is ignored while the write is in flight
  await expect(sw).not.toBeChecked()
  releasePut()
  await expect(sw).toBeChecked()
  await ctx.close()
})
