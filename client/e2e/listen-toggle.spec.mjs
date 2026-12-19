// "Listen to response" is a play/stop toggle: click -> stop icon + aria-pressed + localized label; click again ->
// stops without restarting; click on another message -> only that one speaks; leaving the conversation stops it.
// speechSynthesis is mocked (headless Chromium has no voices): the spec drives the REAL rendered buttons.
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx

test('listen buttons toggle play/stop, replace each other, and stop on navigation', async ({ browser }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  try {
    const page = await ctx.newPage()
    await page.addInitScript(() => {
      window.__speechProbe = { spoken: [], cancels: 0 }
      window.SpeechSynthesisUtterance = class {
        constructor(text) {
          this.text = text
        }
      }
      const synthesis = window.speechSynthesis
      synthesis.getVoices = () => []
      synthesis.cancel = () => {
        window.__speechProbe.cancels++
      }
      synthesis.speak = (utterance) => {
        window.__speechProbe.spoken.push(utterance.text)
        queueMicrotask(() => utterance.onstart?.())
      }
    })

    const body = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body)
    const user = body.messages.find((message) => message.role === 'user')
    const assistant = body.messages.find((message) => message.role === 'assistant')
    body.messages = [
      user,
      { ...assistant, id: 'speech-a', content: 'First answer for speech.' },
      { ...assistant, id: 'speech-b', content: 'Second answer for speech {{toolcall:callabc123}}.' },
    ]
    await page.route(`**/api/sessions/${ids.s1}/messages`, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    )
    await page.goto(`/#/chat/${ids.s1}`)

    const messages = page.locator('[data-msg-role="assistant"]')
    const first = messages.nth(0)
    const second = messages.nth(1)
    const spoken = () => page.evaluate(() => window.__speechProbe.spoken)

    // click A: stop icon, aria-pressed, localized label
    await first.getByRole('button', { name: 'Listen to response' }).click()
    await expect(first.getByRole('button', { name: 'Stop reading' })).toHaveAttribute('aria-pressed', 'true')
    expect(await spoken()).toEqual(['First answer for speech.'])

    // click A again: stops, and does NOT restart
    await first.getByRole('button', { name: 'Stop reading' }).click()
    await expect(first.getByRole('button', { name: 'Listen to response' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Stop reading' })).toHaveCount(0)
    expect(await spoken()).toEqual(['First answer for speech.'])

    // A then B: only B is speaking, and no tool-call marker is spoken
    await first.getByRole('button', { name: 'Listen to response' }).click()
    await expect(first.getByRole('button', { name: 'Stop reading' })).toHaveAttribute('aria-pressed', 'true')
    await second.getByRole('button', { name: 'Listen to response' }).click()
    await expect(first.getByRole('button', { name: 'Listen to response' })).toBeVisible()
    await expect(second.getByRole('button', { name: 'Stop reading' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('button', { name: 'Stop reading' })).toHaveCount(1)
    const all = await spoken()
    expect(all.at(-1)).not.toMatch(/toolcall|\{\{/)
    expect(all.at(-1)).toContain('Second answer for speech')

    // navigate away: the read stops
    const before = await page.evaluate(() => window.__speechProbe.cancels)
    await page.evaluate((id) => {
      window.location.hash = `#/chat/${id}`
    }, ids.s2)
    await expect(page).toHaveURL(new RegExp(`#\\/chat\\/${ids.s2}$`))
    await expect(page.locator('[data-msg-role="assistant"]').first()).toBeVisible()
    await expect.poll(() => page.evaluate(() => window.__speechProbe.cancels)).toBeGreaterThan(before)
    await expect(page.getByRole('button', { name: 'Stop reading' })).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})
