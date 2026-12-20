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
      window.__speechProbe = { spoken: [], cancels: 0, events: [], utterances: [] }
      window.SpeechSynthesisUtterance = class {
        constructor(text) {
          this.text = text
        }
      }
      const synthesis = window.speechSynthesis
      synthesis.getVoices = () => []
      synthesis.cancel = () => {
        window.__speechProbe.cancels++
        window.__speechProbe.events.push('cancel')
      }
      synthesis.speak = (utterance) => {
        window.__speechProbe.spoken.push(utterance.text)
        window.__speechProbe.events.push(`speak:${utterance.text}`)
        window.__speechProbe.utterances.push(utterance)
        queueMicrotask(() => utterance.onstart?.())
      }
    })

    const body = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body)
    const user = body.messages.find((message) => message.role === 'user')
    const assistant = body.messages.find((message) => message.role === 'assistant')
    body.messages = [
      user,
      { ...assistant, id: 'speech-a', content: 'First answer. Still first, second sentence.' },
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
    const events = () => page.evaluate(() => window.__speechProbe.events)
    // the browser fires `end` on a cancelled utterance: a cancelled read must not chain into its next sentence
    const fireEnd = (i) => page.evaluate((n) => window.__speechProbe.utterances[n].onend?.(), i)

    // click A: stop icon, aria-pressed, localized label
    await first.getByRole('button', { name: 'Listen to response' }).click()
    await expect(first.getByRole('button', { name: 'Stop reading' })).toHaveAttribute('aria-pressed', 'true')
    expect(await spoken()).toEqual(['First answer.'])

    // click A again: stops, and does NOT restart
    const n0 = (await events()).length
    await first.getByRole('button', { name: 'Stop reading' }).click()
    await expect(first.getByRole('button', { name: 'Listen to response' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Stop reading' })).toHaveCount(0)
    // the stop click cancels the active speech exactly once and speaks nothing
    expect((await events()).slice(n0)).toEqual(['cancel'])
    await fireEnd(0)
    expect((await events()).slice(n0)).toEqual(['cancel'])
    expect(await spoken()).toEqual(['First answer.'])

    // A then B: only B is speaking, and no tool-call marker is spoken
    await first.getByRole('button', { name: 'Listen to response' }).click()
    await expect(first.getByRole('button', { name: 'Stop reading' })).toHaveAttribute('aria-pressed', 'true')
    const n1 = (await events()).length
    await second.getByRole('button', { name: 'Listen to response' }).click()
    await expect(first.getByRole('button', { name: 'Listen to response' })).toBeVisible()
    await expect(second.getByRole('button', { name: 'Stop reading' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('button', { name: 'Stop reading' })).toHaveCount(1)
    // A is cancelled before B speaks, and A's late `end` does not speak A's second sentence
    const sw = (await events()).slice(n1)
    expect(sw[0]).toBe('cancel')
    expect(sw.at(-1)).toMatch(/^speak:Second answer for speech/)
    expect(sw.filter((e) => e.startsWith('speak:'))).toHaveLength(1)
    await fireEnd(1)
    const all = await spoken()
    expect(all.some((t) => t.includes('second sentence'))).toBe(false)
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
