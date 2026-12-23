// W3-5: the deck editor's slide-level Design panel and the preview focus ring.
// Cases 1-2 come from the Wave 3 release-gate audit (blockers 1 and 2).
import { test, expect } from '@playwright/test'
import { loadFixtures, newVariantContext, AXE_TAGS } from './lib.mjs'
import AxeBuilder from '@axe-core/playwright'

const fixtures = loadFixtures()
const { ids } = fixtures

async function openDeck(page, baseURL) {
  await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
  const open = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
  await expect(open).toBeVisible()
  await open.click()
  const studio = page.locator('[data-studio="deck"]')
  await expect(studio).toBeVisible()
  return studio
}

test('keyboard focus on the deck preview iframe has a visible indicator', async ({ browser, baseURL }) => {
  const context = await newVariantContext(browser, { theme: 'light', mobile: false })
  try {
    const page = await context.newPage()
    const messages = JSON.parse(fixtures.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages
    await page.route(`**/api/sessions/${ids.s1}/messages`, (route) =>
      route.fulfill({ json: { messages: messages.filter((message) => ['59', '60'].includes(String(message.id))) } })
    )
    await page.goto(`${baseURL}/#/chat/${ids.s1}`, { waitUntil: 'domcontentloaded' })
    const open = page.locator('[data-artifact-card="deck"] [data-card-primary]').first()
    await expect(open).toBeVisible()
    let reached = false
    for (let i = 0; i < 180 && !reached; i++) {
      await page.keyboard.press('Tab')
      reached = await open.evaluate((el) => document.activeElement === el)
    }
    expect(reached).toBe(true)
    await page.keyboard.press('Enter')
    const studio = page.locator('[data-studio="deck"]')
    await expect(studio).toBeVisible()
    // Focus inside a sandboxed iframe never matches :focus-visible on the iframe
    // element, so the preview's keyboard stop (and its ring) is the wrapper.
    const preview = studio.locator('[data-slide-preview]').first()
    await expect(preview).toBeVisible()
    let focused = false
    for (let i = 0; i < 40 && !focused; i++) {
      await page.keyboard.press('Tab')
      focused = await preview.evaluate((el) => document.activeElement === el)
    }
    expect(focused).toBe(true)
    const style = await preview.evaluate((el) => ({ focusVisible: el.matches(':focus-visible'), outlineStyle: getComputedStyle(el).outlineStyle, outlineWidth: getComputedStyle(el).outlineWidth }))
    expect(style).toEqual({ focusVisible: true, outlineStyle: 'solid', outlineWidth: '2px' })
    // nothing else inside the preview is a stop of its own: Tab leaves it
    await page.keyboard.press('Tab')
    expect(await preview.evaluate((el) => el.contains(document.activeElement))).toBe(false)
  } finally {
    await context.close()
  }
})

test('opening the deck editor shows slide-level Design controls by default', async ({ browser, baseURL }) => {
  const context = await newVariantContext(browser, { theme: 'light', mobile: false })
  try {
    const page = await context.newPage()
    const studio = await openDeck(page, baseURL)
    await studio.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.locator('#deck-rail-tab-slides')).toBeVisible()
    await expect(page.getByText(/slide margins/i)).toBeVisible()
  } finally {
    await context.close()
  }
})

// ---- behaviour of the slide-level controls (stateful deck endpoint) ----
const blocks = JSON.parse(fixtures.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((m) => m.id === '60').blocks
const deckBlock = blocks.find((b) => b.type === 'deck-html')

async function openEditor(browser, baseURL) {
  const state = { deck: { id: ids.deck, sessionId: ids.s1, title: deckBlock.title, slides: [...deckBlock.slides], format: 'html' }, patches: [] }
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      const body = req.postDataJSON()
      state.deck = { ...state.deck, ...body }
      state.patches.push(body.slides)
      return route.fulfill({ json: { deck: state.deck } })
    }
    return route.fulfill({ json: { deck: state.deck } })
  })
  const page = await ctx.newPage()
  const studio = await openDeck(page, baseURL)
  await studio.getByRole('button', { name: 'Edit', exact: true }).click()
  const design = studio.locator('[data-slide-design]')
  await expect(design).toBeVisible()
  return { ctx, page, studio, design, state }
}
const rootStyle = (studio) => studio.locator('iframe[title]').first().contentFrame().locator('section').first()
// The slide iframe is replaced as each edit lands, so a read can hit a detached frame. Every read of the slide
// root goes through rootRead (null while the frame is swapped) and is polled; settled() waits for a first good read.
const rootRead = (studio, fn, arg) => rootStyle(studio).evaluate(fn, arg).catch(() => null)
const bgOf = (el) => getComputedStyle(el).backgroundColor
const settled = async (read) => {
  let value = null
  await expect.poll(async () => ((value = await read()) !== null)).toBe(true)
  return value
}
const save = async (studio) => studio.getByRole('button', { name: 'Save', exact: true }).click()

test('slide Design panel: swatches come from the active DS and the background is undoable and survives Save + reload', async ({ browser, baseURL }) => {
  const { ctx, page, studio, design, state } = await openEditor(browser, baseURL)
  try {
    await expect(design.getByRole('heading', { name: 'Slide 1' })).toBeVisible()
    // the fixture DS declares these four brand colours and nothing else
    await expect(design.getByRole('button', { name: /^(background|primary|secondary|accent)$/ })).toHaveCount(4)
    const before = await settled(() => rootRead(studio, bgOf))
    await design.getByRole('button', { name: 'background', exact: true }).click() // #F9F7F4
    await expect.poll(() => rootRead(studio, bgOf)).toBe('rgb(249, 247, 244)')
    await expect(design.getByRole('button', { name: 'background', exact: true })).toHaveAttribute('aria-pressed', 'true')

    await studio.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(() => rootRead(studio, bgOf)).toBe(before)
    await studio.getByRole('button', { name: 'Redo', exact: true }).click()
    await expect.poll(() => rootRead(studio, bgOf)).toBe('rgb(249, 247, 244)')

    await save(studio)
    await expect.poll(() => state.patches.length).toBeGreaterThan(0)
    expect(state.patches.at(-1)[0]).toMatch(/background:\s*(#F9F7F4|rgb\(249, 247, 244\))/i)
    await page.reload()
    const again = await (async () => {
      const s = page.locator('[data-studio="deck"]')
      if (!(await s.isVisible().catch(() => false))) {
        await page.locator('[data-artifact-card="deck"] [data-card-primary]').first().click()
      }
      return s
    })()
    await expect(again).toBeVisible()
    await expect.poll(() => again.locator('iframe[title]').first().contentFrame().locator('section').first().evaluate(bgOf).catch(() => null)).toBe('rgb(249, 247, 244)')
  } finally {
    await ctx.close()
  }
})

test('slide Design panel: margins write the slide padding', async ({ browser, baseURL }) => {
  const { ctx, studio, design } = await openEditor(browser, baseURL)
  try {
    const top = design.getByLabel('Top', { exact: true })
    await expect(top).toHaveValue('96px') // the fixture slide 1 is padding:96px, shown as authored
    await top.fill('40')
    await top.press('Enter')
    await expect.poll(() => rootStyle(studio).evaluate((el) => getComputedStyle(el).paddingTop).catch(() => null)).toBe('40px')
    await expect.poll(() => rootStyle(studio).evaluate((el) => getComputedStyle(el).paddingLeft).catch(() => null)).toBe('96px') // the other sides are kept
    await design.getByLabel('Left', { exact: true }).fill('52')
    await design.getByLabel('Left', { exact: true }).press('Enter')
    await expect.poll(() => rootStyle(studio).evaluate((el) => getComputedStyle(el).paddingLeft).catch(() => null)).toBe('52px')
    await expect.poll(() => rootStyle(studio).evaluate((el) => el.getAttribute('style')).catch(() => '')).toContain('padding: 40px 96px 96px 52px')
  } finally {
    await ctx.close()
  }
})

test('slide Design panel: the grid is an editor-only overlay that never touches the slide HTML', async ({ browser, baseURL }) => {
  const { ctx, studio, design, state } = await openEditor(browser, baseURL)
  try {
    await expect(studio.locator('[data-slide-grid]')).toHaveCount(0) // off by default
    const htmlOf = () => rootRead(studio, (el) => el.outerHTML)
    const htmlBefore = await settled(htmlOf)
    await design.getByRole('switch', { name: 'Grid' }).click()
    const grid = studio.locator('[data-slide-grid]')
    await expect(grid).toBeVisible()
    await expect(grid.locator('rect')).toHaveCount(12)
    await design.getByLabel('Columns').fill('6')
    await expect(grid.locator('rect')).toHaveCount(6)
    expect(await settled(htmlOf)).toBe(htmlBefore) // the slide DOM is untouched
    await expect(studio.getByRole('button', { name: 'Save', exact: true })).toBeDisabled() // not a change to the deck
    expect(state.patches).toHaveLength(0)
    await design.getByRole('switch', { name: 'Grid' }).click()
    await expect(studio.locator('[data-slide-grid]')).toHaveCount(0)
  } finally {
    await ctx.close()
  }
})

// ---- QA r1 blocking 1: editing one margin must not rewrite the untouched sides ----
async function openWithPadding(browser, baseURL, padding) {
  const state = {
    deck: { id: ids.deck, sessionId: ids.s1, title: deckBlock.title, slides: [deckBlock.slides[0].replace('padding:96px', `padding:${padding}`)], format: 'html' },
    patches: [],
  }
  const ctx = await newVariantContext(browser, { theme: 'light', mobile: false })
  await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON()
      state.deck = { ...state.deck, ...body }
      state.patches.push(body.slides)
    }
    return route.fulfill({ json: { deck: state.deck } })
  })
  const page = await ctx.newPage()
  const studio = await openDeck(page, baseURL)
  await studio.getByRole('button', { name: 'Edit', exact: true }).click()
  const design = studio.locator('[data-slide-design]')
  await expect(design).toBeVisible()
  return { ctx, studio, design, state }
}

test('editing one slide margin keeps the untouched sides in their own CSS units', async ({ browser, baseURL }) => {
  const { ctx, studio, design } = await openWithPadding(browser, baseURL, '2rem 3rem 4rem 5rem')
  try {
    const frameRoot = rootStyle(studio)
    // the iframe is replaced as an edit lands, so every read retries until the new frame answers
    const padding = (side) => () => frameRoot.evaluate((el, s) => getComputedStyle(el)[s], side).catch(() => null)
    const styleAttr = () => frameRoot.evaluate((el) => el.getAttribute('style')).catch(() => null)
    await expect.poll(padding('paddingRight')).toBe('48px')
    await design.getByLabel('Top', { exact: true }).fill('40')
    await design.getByLabel('Top', { exact: true }).press('Enter')
    await expect.poll(padding('paddingTop')).toBe('40px')
    await expect.poll(padding('paddingRight')).toBe('48px')
    await expect.poll(padding('paddingBottom')).toBe('64px')
    await expect.poll(padding('paddingLeft')).toBe('80px')
    // the stored CSS still says rem for the sides nobody touched
    await expect.poll(styleAttr).toMatch(/3rem/)
    await expect.poll(styleAttr).toMatch(/4rem/)
    await expect.poll(styleAttr).toMatch(/5rem/)
    // the panel shows the original value, unit included
    await expect(design.getByLabel('Right', { exact: true })).toHaveValue('3rem')
  } finally {
    await ctx.close()
  }
})

test('percent and calc() margins survive an edit of another side, and one edit is one undo step', async ({ browser, baseURL }) => {
  const { ctx, studio, design } = await openWithPadding(browser, baseURL, '2rem 10% calc(1rem + 4px) 5em')
  try {
    const frameRoot = rootStyle(studio)
    await design.getByLabel('Left', { exact: true }).fill('52')
    await design.getByLabel('Left', { exact: true }).press('Enter')
    await expect.poll(() => frameRoot.evaluate((el) => getComputedStyle(el).paddingLeft).catch(() => null)).toBe('52px')
    // the iframe is replaced as an edit lands, so read the stored style with retries
    const styleOf = async () => frameRoot.evaluate((el) => el.getAttribute('style')).catch(() => '')
    await expect.poll(styleOf).toMatch(/10%/)
    await expect.poll(styleOf).toMatch(/calc\((4px \+ 1rem|1rem \+ 4px)\)/) // the browser may reorder the sum
    await expect.poll(styleOf).toMatch(/2rem/)
    // a unit typed by the user is written as typed
    await design.getByLabel('Top', { exact: true }).fill('3rem')
    await design.getByLabel('Top', { exact: true }).press('Enter')
    await expect.poll(() => frameRoot.evaluate((el) => getComputedStyle(el).paddingTop).catch(() => null)).toBe('48px')
    // one edit = one undo step
    await studio.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(() => frameRoot.evaluate((el) => getComputedStyle(el).paddingTop).catch(() => null)).toBe('32px')
    await expect.poll(() => frameRoot.evaluate((el) => getComputedStyle(el).paddingLeft).catch(() => null)).toBe('52px')
    await studio.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(() => frameRoot.evaluate((el) => getComputedStyle(el).paddingLeft).catch(() => null)).toBe('80px')
  } finally {
    await ctx.close()
  }
})

// ---- QA r2: a typed margin is ONE edit (commit on blur/Enter), one undo step ----
const paddingTopOf = (studio) => async () => {
  try {
    return await rootStyle(studio).evaluate((el) => getComputedStyle(el).paddingTop)
  } catch {
    return null // the iframe is replaced as each edit operation updates the slide
  }
}

test('typing a margin value is one undo step', async ({ browser, baseURL }) => {
  const { ctx, studio, design } = await openEditor(browser, baseURL)
  try {
    const top = design.getByLabel('Top', { exact: true })
    const paddingTop = paddingTopOf(studio)
    await expect(top).toHaveValue(/^(96|96px)$/)
    await top.fill('')
    await top.pressSequentially('40')
    await top.press('Enter')
    await expect.poll(paddingTop).toBe('40px')
    await studio.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect.poll(paddingTop).toBe('96px')
    await expect(studio.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled() // that was the only entry
  } finally {
    await ctx.close()
  }
})

test('margin field: blur commits, an unchanged blur is no edit, Escape reverts, invalid input is no edit', async ({ browser, baseURL }) => {
  const { ctx, page, studio, design } = await openEditor(browser, baseURL)
  try {
    const top = design.getByLabel('Top', { exact: true })
    const undo = studio.getByRole('button', { name: 'Undo', exact: true })
    const paddingTop = paddingTopOf(studio)
    await expect(top).toHaveValue('96px')
    // focus + blur with nothing typed: no edit, nothing to undo
    await top.focus()
    await top.blur()
    await expect(undo).toBeDisabled()
    // typed then Escape: reverted, nothing written
    await top.fill('55')
    await top.press('Escape')
    await expect(top).toHaveValue('96px')
    await expect.poll(paddingTop).toBe('96px')
    await expect(undo).toBeDisabled()
    // invalid input: shown while typing, never written, even on blur
    await top.fill('calc(banana)')
    await expect(top).toHaveValue('calc(banana)')
    await design.getByLabel('Left', { exact: true }).focus() // blur the Top field
    await expect.poll(paddingTop).toBe('96px')
    await expect(undo).toBeDisabled()
    await expect(top).toHaveValue('96px') // reverted to the stored value
    // typed then blur: committed once
    await top.fill('40')
    await expect.poll(paddingTop).toBe('96px') // not yet: still being typed
    await page.locator('body').click({ position: { x: 2, y: 2 } })
    await expect.poll(paddingTop).toBe('40px')
    await undo.click()
    await expect.poll(paddingTop).toBe('96px')
    await expect(undo).toBeDisabled()
  } finally {
    await ctx.close()
  }
})

test.describe("w1-5-qa-red", () => {
  const fx = loadFixtures()
  const { ids } = fx
  const blocks = JSON.parse(fx.routes[`GET /api/sessions/${ids.s1}/messages`].body).messages.find((m) => m.id === '60').blocks
  const deckBlock = blocks.find((b) => b.type === 'deck-html')

  function freshDeck() {
    return {
      id: ids.deck,
      sessionId: ids.s1,
      title: deckBlock.title,
      slides: JSON.parse(JSON.stringify(deckBlock.slides)),
      format: 'html',
    }
  }

  async function openDeck(browser, baseURL, { theme = 'dark', width = 1440, height = 900, expanded = true, reducedMotion = false, patchFails = false, fakeClock = false } = {}) {
    const ctx = await newVariantContext(browser, { theme, mobile: false })
    if (!expanded) await ctx.addInitScript(() => localStorage.setItem('prism-deck-focus', '0'))
    const state = { deck: freshDeck(), patches: [], tweaks: [] }
    await ctx.route(`**/api/decks/${ids.deck}`, async (route) => {
      const request = route.request()
      if (request.method() === 'PATCH') {
        if (patchFails) return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'save_failed' }) })
        const body = request.postDataJSON()
        state.deck = { ...state.deck, ...body }
        state.patches.push(body)
        return route.fulfill({ json: { deck: state.deck } })
      }
      return route.fulfill({ json: { deck: state.deck } })
    })
    await ctx.route(`**/api/decks/${ids.deck}/tweak`, async (route) => {
      const body = route.request().postDataJSON()
      state.tweaks.push(body)
      return route.fulfill({ json: { deck: state.deck, usage: { prompt_tokens: 10, completion_tokens: 5 }, model: 'fixture' } })
    })
    const page = await ctx.newPage()
    if (reducedMotion) await page.emulateMedia({ reducedMotion: 'reduce' })
    if (fakeClock) await page.clock.install()
    await page.setViewportSize({ width, height })
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const opener = page.getByText('Open in Slides Studio').first()
    await opener.waitFor()
    await opener.click()
    const root = page.locator('[data-studio="deck"]')
    await root.waitFor()
    await root.locator('iframe').first().waitFor()
    return { ctx, page, root, opener, state }
  }

  for (const theme of ['light', 'dark']) {
    test(`W1-5 QA: Retry uses the ink action colors in ${theme}`, async ({ browser, baseURL }) => {
      const { ctx, page, root } = await openDeck(browser, baseURL, { theme, patchFails: true })
      try {
        await root.getByRole('textbox', { name: 'Speaker notes' }).fill('force save failure')
        const retry = root.getByRole('button', { name: 'Retry' })
        await expect(retry).toBeVisible()
        const expected = await page.evaluate(() => {
          const probe = document.createElement('i')
          probe.style.backgroundColor = 'var(--action)'
          probe.style.color = 'var(--on-action)'
          document.body.appendChild(probe)
          const s = getComputedStyle(probe)
          const colors = { bg: s.backgroundColor, fg: s.color }
          probe.remove()
          return colors
        })
        const actual = await retry.evaluate((el) => {
          const s = getComputedStyle(el)
          return { bg: s.backgroundColor, fg: s.color }
        })
        expect(actual).toEqual(expected)
      } finally {
        await ctx.close()
      }
    })
  }

  test('W1-5 QA: Escape closes the 1000 px modal panel and restores focus to its opener', async ({ browser, baseURL }) => {
    const { ctx, page, root, opener } = await openDeck(browser, baseURL, { width: 1000, height: 800 })
    try {
      await expect(root).toHaveAttribute('role', 'dialog')
      await page.keyboard.press('Escape')
      await expect(root).toBeHidden()
      // the opener's text sits in a <span> inside the card's button; focus returns to that button
      await expect(opener.locator('xpath=ancestor-or-self::button[1]')).toBeFocused()
    } finally {
      await ctx.close()
    }
  })

  test('W1-5 QA: a modal overlay makes the background chat unavailable', async ({ browser, baseURL }) => {
    test.setTimeout(20000)
    const { ctx, page, root } = await openDeck(browser, baseURL, { width: 1000, height: 800, expanded: false })
    try {
      await expect(root).toHaveAttribute('aria-modal', 'true')
      const composer = page.locator('textarea[placeholder^="Ask something"]')
      await expect(composer).toBeVisible()
      // forced: an inert background cannot receive the click, which is the point (no actionability wait)
      await composer.click({ timeout: 3000, force: true })
      await expect(composer).not.toBeFocused()
    } finally {
      await ctx.close()
    }
  })

  test('W1-5 QA: ArrowRight in an expanded layer tree moves to its first child without changing slides', async ({ browser, baseURL }) => {
    const { ctx, page, root } = await openDeck(browser, baseURL)
    try {
      await root.getByRole('button', { name: 'Edit', exact: true }).click()
      const layersTab = root.getByRole('tab', { name: 'Layers' })
      await expect(layersTab).toBeVisible()
      await layersTab.click()
      const tree = root.getByRole('tree')
      const rows = tree.getByRole('treeitem')
      const activeSlide = root.locator('[data-deck-stage] iframe')
      const before = await activeSlide.getAttribute('title')
      await rows.first().focus()
      await page.keyboard.press('ArrowRight')
      await expect(activeSlide).toHaveAttribute('title', before)
      await expect(tree.getByRole('treeitem').nth(1)).toBeFocused()
    } finally {
      await ctx.close()
    }
  })

  test('W1-5 QA: the Layers panel is axe-clean in edit mode', async ({ browser, baseURL }) => {
    const { ctx, root, page } = await openDeck(browser, baseURL)
    try {
      await root.getByRole('button', { name: 'Edit', exact: true }).click()
      const layersTab = root.getByRole('tab', { name: 'Layers' })
      await expect(layersTab).toBeVisible()
      await layersTab.click()
      const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  test('W1-5: docked above 1100 px the panel is not modal: nothing is inert and Escape leaves it open', async ({ browser, baseURL }) => {
    const { ctx, page, root } = await openDeck(browser, baseURL, { expanded: false })
    try {
      await expect(root).not.toHaveAttribute('aria-modal', 'true')
      await expect(page.locator('[inert]')).toHaveCount(0)
      await root.locator('[data-deck-stage]').click()
      await page.keyboard.press('Escape')
      await expect(root).toBeVisible()
      // and once the overlay closes at 1000 px, the chat is usable again
      await page.setViewportSize({ width: 1000, height: 800 })
      await expect(root).toHaveAttribute('aria-modal', 'true')
      await page.keyboard.press('Escape')
      await expect(root).toBeHidden()
      await expect(page.locator('[inert]')).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })
})
