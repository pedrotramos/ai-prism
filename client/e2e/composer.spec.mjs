// Composer flows: the "/" command menu, the "+" menu, attachments (picker,
// paste, drag and drop), Enter/Shift+Enter/Esc, touch-target sizes, the
// disabled-send token and axe on the open menus. Each flow runs with the
// keyboard only, and the "+" menu also with the mouse. English UI (the
// harness context is en-US), so the selectors use the English copy.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, newVariantContext, SCREENS, VARIANTS, variantName, AXE_TAGS, contextOptions, FETCH_SHIM } from './lib.mjs'
import { ARCHIVE_POLICY, MIXED, makeFolder } from './archive-fixtures.mjs'

const { ids } = loadFixtures()

async function open(browser, baseURL, variant = { theme: 'dark', mobile: false }) {
  const ctx = await newVariantContext(browser, variant)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await SCREENS.welcome(page, baseURL, ids)
  // ARIA 1.1 combobox: a named wrapper (role=combobox) owns the listbox; the
  // textarea inside it is the plain multiline textbox that takes the typing
  const box = page.getByRole('textbox', { name: 'Message' })
  const combo = page.getByRole('combobox', { name: 'Message' })
  return { ctx, page, errors, box, combo }
}

const slashMenu = (page) => page.getByRole('listbox', { name: 'Commands' })
const plusButton = (page) => page.getByRole('button', { name: 'Add files and more' })
const plusMenu = (page) => page.getByRole('menu', { name: 'Add files and more' })

test('the message box is an ARIA 1.1 combobox whose "/" popup is a listbox of options', async ({ browser, baseURL }) => {
  const { ctx, page, box, combo, errors } = await open(browser, baseURL)
  // the textarea keeps its native role (axe: no role on <textarea>) and stays multiline
  expect(await page.locator('[data-composer] textarea').getAttribute('role')).toBeNull()
  await expect(box).toHaveAttribute('aria-autocomplete', 'list')
  expect(await box.evaluate((el) => el.closest('[role="combobox"]') !== null)).toBe(true)
  // closed: a collapsed combobox that owns nothing; the textbox points at nothing
  await expect(combo).toHaveAttribute('aria-haspopup', 'listbox')
  await expect(combo).toHaveAttribute('aria-expanded', 'false')
  expect(await combo.getAttribute('aria-owns')).toBeNull()
  expect(await combo.getAttribute('aria-controls')).toBeNull()
  expect(await box.getAttribute('aria-controls')).toBeNull()
  expect(await box.getAttribute('aria-activedescendant')).toBeNull()
  await box.focus()
  await page.keyboard.type('/')
  const list = slashMenu(page)
  await expect(list).toBeVisible()
  await expect(combo).toHaveAttribute('aria-expanded', 'true')
  const listId = await list.getAttribute('id')
  expect(listId).toBeTruthy()
  await expect(combo).toHaveAttribute('aria-owns', listId)
  await expect(combo).toHaveAttribute('aria-controls', listId)
  await expect(box).toHaveAttribute('aria-controls', listId)
  const options = list.getByRole('option')
  const n = await options.count()
  expect(n).toBeGreaterThan(0)
  expect(await page.locator('[data-composer] [role="menuitem"]').count()).toBe(0)
  // ids are unique and the active one is the only aria-selected option
  const ids = await options.evaluateAll((els) => els.map((e) => e.id))
  expect(new Set(ids).size).toBe(ids.length)
  const active = await box.getAttribute('aria-activedescendant')
  expect(active).toBe(ids[0])
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  expect(await list.locator('[role="option"][aria-selected="true"]').count()).toBe(1)
  await page.keyboard.press('ArrowDown')
  await expect(box).toHaveAttribute('aria-activedescendant', ids[1])
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
  await expect(options.first()).toHaveAttribute('aria-selected', 'false')
  await expect(box).toBeFocused()
  // the result count is announced politely and follows the filter
  const status = page.locator('[data-composer] [role="status"][aria-live="polite"]')
  await expect(status).toHaveText(`${n} suggestions`)
  await page.keyboard.type('hel')
  await expect(status).toHaveText('1 suggestion')
  // Esc collapses the combobox and keeps the text
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(combo).toHaveAttribute('aria-expanded', 'false')
  expect(await combo.getAttribute('aria-owns')).toBeNull()
  expect(await combo.getAttribute('aria-controls')).toBeNull()
  expect(await box.getAttribute('aria-activedescendant')).toBeNull()
  expect(await box.getAttribute('aria-controls')).toBeNull()
  await expect(box).toHaveValue('/hel')
  await expect(status).toHaveText('')
  expect(errors).toEqual([])
  await ctx.close()
})

test('keyboard: "/" opens the command menu, arrows move, Esc closes, Enter runs /help', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.focus()
  await page.keyboard.type('/')
  const menu = slashMenu(page)
  await expect(menu).toBeVisible()
  const items = menu.getByRole('option')
  await expect(items.filter({ hasText: '/compact' })).toHaveCount(1)
  await expect(items.filter({ hasText: '/help' })).toHaveCount(1)
  // the highlighted item is announced through aria-activedescendant
  const first = await box.getAttribute('aria-activedescendant')
  expect(first).toBeTruthy()
  await page.keyboard.press('ArrowDown')
  const second = await box.getAttribute('aria-activedescendant')
  expect(second).toBeTruthy()
  expect(second).not.toBe(first)
  await expect(page.locator(`#${second}`)).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(box).toHaveValue('/')
  // typing again reopens and filters
  await page.keyboard.type('hel')
  await expect(menu).toBeVisible()
  await expect(menu.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  const help = page.getByRole('region', { name: 'Commands and shortcuts' })
  await expect(help).toBeVisible()
  await expect(box).toHaveValue('')
  await expect(box).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
  expect(errors).toEqual([])
  await ctx.close()
})

test('the command filter is accent- and case-insensitive and knows every language', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  // 'aju' would also match the Spanish 'ajustes' (settings)
  await box.fill('/AJÚD')
  await expect(slashMenu(page).getByRole('option')).toHaveCount(1)
  await expect(slashMenu(page).getByRole('option').first()).toContainText('/help')
  await box.fill('/compactar')
  await expect(slashMenu(page).getByRole('option').first()).toContainText('/compact')
  await box.fill('/nothing-matches')
  await expect(slashMenu(page)).toBeHidden()
  expect(errors).toEqual([])
  await ctx.close()
})

test('a typed command with trailing spaces runs on Enter and is not sent to the model', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.focus()
  await page.keyboard.type('/help   ')
  await expect(slashMenu(page)).toBeHidden()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: 'Commands and shortcuts' })).toBeVisible()
  expect(await page.evaluate(() => !!window.__sse)).toBe(false)
  expect(errors).toEqual([])
  await ctx.close()
})

test('/compact in English reaches the compaction path without a confirm dialog', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  let dialogs = 0
  page.on('dialog', (d) => {
    dialogs++
    d.dismiss()
  })
  await box.fill('/compact ')
  await box.press('Enter')
  // a brand-new chat has nothing to compact: the app's toast answers, no turn starts
  await expect(page.getByText('Send a message before compacting')).toBeVisible()
  expect(await page.evaluate(() => !!window.__sse)).toBe(false)
  expect(dialogs).toBe(0)
  expect(errors).toEqual([])
  await ctx.close()
})

test('the command menu renders within 100 ms of the keystroke', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.focus()
  await page.evaluate(() => {
    window.__slashTiming = {}
    document.addEventListener('keydown', (e) => {
      if (e.key === '/') window.__slashTiming.down = performance.now()
    }, { capture: true })
    new MutationObserver(() => {
      if (!window.__slashTiming.shown && document.querySelector('[role="listbox"][aria-label="Commands"]')) {
        window.__slashTiming.shown = performance.now()
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
  await page.keyboard.type('/')
  await expect(slashMenu(page)).toBeVisible()
  const { down, shown } = await page.evaluate(() => window.__slashTiming)
  expect(shown - down).toBeLessThan(100)
  expect(errors).toEqual([])
  await ctx.close()
})

test('Enter sends, Shift+Enter adds a line, and the user bubble shows before the server answers', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.focus()
  await page.keyboard.type('first line')
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('second line')
  await expect(box).toHaveValue('first line\nsecond line')
  expect(await page.evaluate(() => !!window.__sse)).toBe(false)
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => !!window.__sse)
  // no SSE event yet (not even meta): the bubble is already in the thread
  await expect(page.getByText('second line').first()).toBeVisible()
  await expect(box).toHaveValue('')
  await page.evaluate((sid) => {
    window.__sse.push({ type: 'meta', sessionId: sid, isNew: true })
    window.__sse.push({ type: 'token', value: 'Noted.' })
  }, ids.s2)
  await expect(page.getByText('Noted.')).toBeVisible()
  await page.evaluate(() => {
    window.__sse.push({ type: 'done' })
    window.__sse.end()
  })
  expect(errors).toEqual([])
  await ctx.close()
})

test('keyboard: the + menu opens, roves with arrows, closes on Esc and attaches a file', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.focus()
  await page.keyboard.press('Tab')
  await expect(plusButton(page)).toBeFocused()
  await expect(plusButton(page)).toHaveAttribute('aria-haspopup', 'menu')
  await page.keyboard.press('Enter')
  const menu = plusMenu(page)
  await expect(menu).toBeVisible()
  await expect(plusButton(page)).toHaveAttribute('aria-expanded', 'true')
  const items = menu.getByRole('menuitem')
  const count = await items.count()
  expect(count).toBeGreaterThanOrEqual(2)
  expect(count).toBeLessThanOrEqual(7)
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(items.nth(1)).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(plusButton(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(items.first()).toBeFocused()
  const chooser = page.waitForEvent('filechooser')
  await page.keyboard.press('Enter')
  await (await chooser).setFiles({ name: 'report.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2\n') })
  await expect(page.getByRole('button', { name: 'Remove report.csv' })).toBeVisible()
  await page.getByRole('button', { name: 'Remove report.csv' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Remove report.csv' })).toBeHidden()
  expect(errors).toEqual([])
  await ctx.close()
})

test('mouse: the + menu adds images through an image-only picker', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser, baseURL)
  await plusButton(page).click()
  const chooser = page.waitForEvent('filechooser')
  await plusMenu(page).getByRole('menuitem', { name: /Add images/ }).click()
  const fc = await chooser
  expect(await fc.element().getAttribute('accept')).toBe('image/*')
  await fc.setFiles({ name: 'chart.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') })
  await expect(page.getByRole('button', { name: 'Remove chart.png' })).toBeVisible()
  // clicking outside closes a menu that is open
  await plusButton(page).click()
  await expect(plusMenu(page)).toBeVisible()
  await page.mouse.click(5, 5)
  await expect(plusMenu(page)).toBeHidden()
  expect(errors).toEqual([])
  await ctx.close()
})

test('pasting an image and dropping a file both attach them', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.focus()
  await page.evaluate(() => {
    const ta = document.querySelector('textarea')
    const paste = new DataTransfer()
    paste.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }))
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: paste, bubbles: true, cancelable: true }))
    const drop = new DataTransfer()
    drop.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }))
    ta.dispatchEvent(new DragEvent('dragover', { dataTransfer: drop, bubbles: true, cancelable: true }))
    ta.dispatchEvent(new DragEvent('drop', { dataTransfer: drop, bubbles: true, cancelable: true }))
  })
  await expect(page.getByRole('button', { name: /^Remove pasted-1-/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Remove notes.txt' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(errors).toEqual([])
  await ctx.close()
})

test('the disabled Send uses the disabled token, not a faded accent', async ({ browser, baseURL }) => {
  for (const theme of ['dark', 'light']) {
    const { ctx, page, errors } = await open(browser, baseURL, { theme, mobile: false })
    const send = page.getByRole('button', { name: 'Send' })
    await expect(send).toBeDisabled()
    const { bg, expected, opacity } = await send.evaluate((el) => {
      const probe = document.createElement('div')
      probe.style.background = 'var(--disabled-bg)'
      document.body.appendChild(probe)
      const expected = getComputedStyle(probe).backgroundColor
      probe.remove()
      const cs = getComputedStyle(el)
      return { bg: cs.backgroundColor, expected, opacity: cs.opacity }
    })
    expect(bg, theme).toBe(expected)
    expect(opacity, theme).toBe('1')
    expect(errors).toEqual([])
    await ctx.close()
  }
})

for (const mobile of [false, true]) {
  test(`touch targets: send, attach, mic and voice are >= ${mobile ? 44 : 32} px at ${mobile ? 390 : 1440} px`, async ({ browser, baseURL }) => {
    const { ctx, page, box, errors } = await open(browser, baseURL, { theme: 'dark', mobile })
    await box.fill('x')
    const min = mobile ? 44 : 32
    const names = ['Send', 'Add files and more', 'Voice mode — talk with the AI']
    if (await page.getByRole('button', { name: 'Dictate (speech to text)' }).count()) names.push('Dictate (speech to text)')
    for (const name of names) {
      const b = await page.getByRole('button', { name, exact: true }).boundingBox()
      expect(b, name).toBeTruthy()
      expect(Math.round(b.width), `${name} width`).toBeGreaterThanOrEqual(min)
      expect(Math.round(b.height), `${name} height`).toBeGreaterThanOrEqual(min)
    }
    expect(errors).toEqual([])
    await ctx.close()
  })
}

for (const variant of VARIANTS) {
  test(`axe: composer closed and with each menu open has no violation of any impact (${variantName(variant)})`, async ({ browser, baseURL }) => {
    const { ctx, page, box, errors } = await open(browser, baseURL, variant)
    const scan = async (label) => {
      // menus fade in; axe must see the final colours, not a frame mid-fade
      await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'))
      const res = await new AxeBuilder({ page }).include('[data-composer]').withTags(AXE_TAGS).analyze()
      // any impact: the a11y ratchet counts minor rules too (aria-allowed-role was one)
      // the failure lists each node's selector and axe's reason, not just the rule
      expect(res.violations.flatMap((v) => v.nodes.map((n) => `${v.id}/${v.impact}: ${n.target.join(' ')} — ${n.failureSummary}`)), label).toEqual([])
    }
    await scan('closed')
    await box.fill('/')
    await expect(slashMenu(page)).toBeVisible()
    await scan('slash menu')
    await box.fill('')
    await plusButton(page).click()
    await expect(plusMenu(page)).toBeVisible()
    await scan('plus menu')
    await page.keyboard.press('Escape')
    await box.fill('/help ')
    await box.press('Enter')
    await expect(page.getByRole('region', { name: 'Commands and shortcuts' })).toBeVisible()
    await scan('help panel')
    expect(errors).toEqual([])
    await ctx.close()
  })
}

// ---- commands wired to the app (ChatView's onCommand) ----

async function runCommand(page, box, text) {
  await box.fill(text)
  await box.press('Enter')
}

test('with the app wired, "/" lists all fifteen commands (nine app commands and six artifact shortcuts)', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.fill('/')
  const labels = await slashMenu(page).getByRole('option').evaluateAll((els) => els.map((e) => e.textContent))
  for (const name of ['/compact', '/context', '/new', '/model', '/skills', '/cost', '/history', '/settings', '/help', '/deck', '/memo', '/spreadsheet', '/image', '/genie', '/python']) {
    expect(labels.some((l) => l.startsWith(name)), name).toBe(true)
  }
  expect(errors).toEqual([])
  await ctx.close()
})

test('/new leaves an open chat for an empty one', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser, baseURL)
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  await page.getByText('Open in Slides Studio').first().waitFor()
  const box = page.getByRole('textbox', { name: 'Message' })
  await runCommand(page, box, '/nova')
  await expect(page.getByText('Open in Slides Studio')).toHaveCount(0)
  await expect(page).toHaveURL(/#\/chat\/?$/)
  expect(errors).toEqual([])
  await ctx.close()
})

test('/history opens the History page and /settings opens Settings', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await runCommand(page, box, '/historial')
  await expect(page).toHaveURL(/#\/history$/)
  await expect(page.getByText('Hiring plan Q1').first()).toBeVisible()
  await page.goto(`${baseURL}/#/chat`)
  const box2 = page.getByRole('textbox', { name: 'Message' })
  await runCommand(page, box2, '/settings')
  // Settings opens on its first tab (the same check as flows.spec.mjs)
  await expect(page.getByRole('button', { name: 'Preferences', exact: true }).first()).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

test('/skills opens Settings on the Skills tab', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  // the Skills tab lists /api/skills, which the recorded fixtures do not cover
  await page.route('**/api/skills', (r) => r.fulfill({ json: { skills: [], isAdmin: false } }))
  await runCommand(page, box, '/skills')
  await expect(page.getByText(/Capabilities AI Prism triggers on its own/)).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

test('/model lists the models and picking one switches the chat model', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await box.fill('/model ')
  const list = slashMenu(page)
  await expect(list.getByRole('option').first()).toBeVisible()
  await box.press('End')
  await page.keyboard.type('kimi')
  await expect(list.getByRole('option')).toHaveCount(1)
  await box.press('Enter')
  await expect(box).toHaveValue('')
  await expect(page.locator('[data-composer]').getByText('Kimi K3').first()).toBeVisible()
  // a typed query that matches nothing says so instead of failing silently
  await runCommand(page, box, '/model no-such-model')
  await expect(page.getByText('No model matches "no-such-model"')).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

test('/cost opens the spend dialog (month and chat) and /context reports the last request size', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser, baseURL)
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  await page.getByText('Open in Slides Studio').first().waitFor()
  const box = page.getByRole('textbox', { name: 'Message' })
  await runCommand(page, box, '/costo')
  const dialog = page.getByRole('dialog', { name: 'Spent this month' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('This conversation')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await box.focus()
  await runCommand(page, box, '/context')
  await expect(page.getByText('The latest request in this chat sent 18,234 tokens to the model')).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

// ---- W1-3: artifact shortcuts, the ink Send button, tools, style and model pickers ----

const picker = (page, name) => page.locator('[data-composer]').getByRole('button', { name })

test('/deck, /memo and /spreadsheet only prefill the message box: nothing is sent', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await open(browser, baseURL)
  await page.route('**/api/chat', (r) => r.abort()) // a send would hit this; none must
  await box.fill('/deck')
  await box.press('Enter')
  await expect(box).toHaveValue('Create a presentation about ')
  await box.fill('/memo quarterly risks')
  await box.press('Enter')
  await expect(box).toHaveValue('Write a memo about quarterly risks')
  await box.fill('/')
  await slashMenu(page).getByRole('option', { name: /^\/spreadsheet/ }).click()
  await expect(box).toHaveValue('Build a spreadsheet with ')
  await expect(box).toBeFocused()
  await expect(page.getByRole('alert')).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

for (const theme of ['light', 'dark']) {
  test(`the Send button is an ink primary: computed colours equal --action / --on-action (${theme})`, async ({ browser, baseURL }) => {
    const { ctx, page, box } = await open(browser, baseURL, { theme, mobile: false })
    await box.fill('hello')
    const send = page.locator('[data-composer]').getByRole('button', { name: 'Send' })
    await expect(send).toBeEnabled()
    await page.waitForTimeout(400) // the colour transition (150 ms) must have finished
    const c = await send.evaluate((btn) => {
      const probe = document.createElement('button')
      probe.style.backgroundColor = 'var(--action)'
      probe.style.color = 'var(--on-action)'
      document.body.append(probe)
      const want = getComputedStyle(probe)
      const got = getComputedStyle(btn)
      const out = { bg: got.backgroundColor, wantBg: want.backgroundColor, fg: got.color, wantFg: want.color }
      probe.remove()
      return out
    })
    expect(c.bg, JSON.stringify(c)).toBe(c.wantBg)
    expect(c.fg, JSON.stringify(c)).toBe(c.wantFg)
    await ctx.close()
  })
}

test('the tools button shows the icon stack and a count, and the popover is a keyboard dialog', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await open(browser, baseURL)
  await page.route('**/api/mcp/connections', (r) => r.fulfill({ json: { connections: [] } }))
  const tools = page.locator('[data-composer] button[title="Tools"]')
  await expect(tools).toBeVisible()
  await expect(tools.locator('svg').first()).toBeVisible()
  await tools.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Tools' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('switch', { name: 'Genie One' })).toBeVisible()
  await expect(dialog.getByText('Everything runs with your own login. Your admin decides what shows up here.')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(tools).toBeFocused()
  expect(errors).toEqual([])
  await ctx.close()
})

test('selected sources show as chips above the box and the x removes one and saves the chat', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const sessions = JSON.parse(loadFixtures().routes['GET /api/sessions'].body)
  const withSources = {
    ...sessions,
    sessions: sessions.sessions.map((x) =>
      String(x.id) === String(ids.s1)
        ? { ...x, enabled_tools: [{ kind: 'genie', spaceId: 'sp1', title: 'Sales space' }, { kind: 'vector-search', indexName: 'docs_idx' }] }
        : x
    ),
  }
  await page.route('**/api/sessions', (r) => r.fulfill({ json: withSources }))
  const patches = []
  await page.route(`**/api/sessions/${ids.s1}`, (r) => {
    if (r.request().method() === 'PATCH') {
      patches.push(JSON.parse(r.request().postData() || '{}'))
      return r.fulfill({ json: { ok: true } })
    }
    return r.fallback()
  })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const chips = page.getByRole('list', { name: 'Selected sources' })
  await expect(chips.getByText('Sales space')).toBeVisible()
  await expect(chips.getByText('docs_idx')).toBeVisible()
  await chips.getByRole('button', { name: 'Remove source Sales space' }).click()
  await expect(chips.getByText('Sales space')).toHaveCount(0)
  await expect.poll(() => patches.at(-1)?.enabled_tools?.map((t) => t.kind)).toEqual(['vector-search'])
  await ctx.close()
})

test('the style picker writes the chat system_prompt and Escape closes it', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const patches = []
  await page.route(`**/api/sessions/${ids.s1}`, (r) => {
    if (r.request().method() === 'PATCH') {
      patches.push(JSON.parse(r.request().postData() || '{}'))
      return r.fulfill({ json: { ok: true } })
    }
    return r.fallback()
  })
  await page.goto(`${baseURL}/#/chat/${ids.s1}`)
  const trigger = picker(page, /^Response style:/)
  await expect(trigger).toBeVisible()
  await trigger.click()
  const menu = page.getByRole('menu', { name: 'Response style' })
  await expect(menu.getByRole('menuitemradio', { name: /Default/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await trigger.click()
  await menu.getByRole('menuitemradio', { name: /Executive/ }).click()
  await expect.poll(() => patches.at(-1)?.system_prompt).toMatch(/senior consultant/)
  await expect(picker(page, 'Response style: Executive')).toBeVisible()
  await ctx.close()
})

// ---- W1-3 QA r1: keyboard handoff between picker copies, and a failed style save ----

const firstModel = JSON.parse(loadFixtures().routes['GET /api/models'].body).models[0]

test('composer model picker by keyboard: Enter opens one dialog with focus inside; Escape closes it and returns focus to the trigger', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await SCREENS['chat-rich'](page, baseURL, ids)
  // the header copy is gone (W1-1): the composer holds the only model picker
  const triggers = page.getByRole('button', { name: `Model: ${firstModel.label}` })
  const dialogs = page.getByRole('dialog', { name: 'Models via AI Gateway' })
  await expect(triggers).toHaveCount(1)
  await triggers.focus()
  await page.keyboard.press('Enter')
  await expect(dialogs).toHaveCount(1)
  await expect(dialogs.locator(':focus')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(dialogs).toHaveCount(0)
  await expect(triggers).toBeFocused()
  await ctx.close()
})

test('composer Tools picker by keyboard: Enter opens one dialog with focus inside; Escape closes it and returns focus to the trigger', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/mcp/connections', (r) => r.fulfill({ json: { connections: [] } }))
  await SCREENS['chat-rich'](page, baseURL, ids)
  const triggers = page.locator('button[title="Tools"]')
  const dialogs = page.getByRole('dialog', { name: 'Tools' })
  await expect(triggers).toHaveCount(1)
  await triggers.focus()
  await page.keyboard.press('Enter')
  await expect(dialogs).toHaveCount(1)
  await expect(dialogs.locator(':focus')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(dialogs).toHaveCount(0)
  await expect(triggers).toBeFocused()
  await ctx.close()
})

test('a failed style save reverts the picker and says so', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route(`**/api/sessions/${ids.s1}`, (route) => {
    if (route.request().method() === 'PATCH') return route.fulfill({ status: 500, json: { error: 'save failed' } })
    return route.fallback()
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
  const trigger = page.locator('[data-composer]').getByRole('button', { name: /^Response style:/ })
  await trigger.click()
  await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Executive/ }).click()
  await expect(page.getByRole('alert').filter({ hasText: /style/i })).toBeVisible()
  await expect(trigger).toHaveAccessibleName('Response style: Default')
  await ctx.close()
})

test('a late older style-save failure does not revert a newer saved style', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  let patchCount = 0
  let completedPatchCount = 0
  let releaseFirstPatch
  await page.route(`**/api/sessions/${ids.s1}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    patchCount += 1
    if (patchCount === 1) {
      await new Promise((resolve) => {
        let released = false
        releaseFirstPatch = async () => {
          if (released) return
          released = true
          await route.fulfill({ status: 500, json: { error: 'first save failed late' } })
          resolve()
        }
      })
      return
    }
    await route.fulfill({ status: 200, json: { ok: true } })
    completedPatchCount += 1
  })
  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    const trigger = page.locator('[data-composer]').getByRole('button', { name: /^Response style:/ })
    await trigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Executive/ }).click()
    await expect.poll(() => patchCount).toBe(1)
    await expect(trigger).toHaveAccessibleName('Response style: Executive')
    await trigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Concise/ }).click()
    await expect.poll(() => completedPatchCount).toBe(1)
    await expect(trigger).toHaveAccessibleName('Response style: Concise')
    await releaseFirstPatch()
    await expect(trigger).toHaveAccessibleName('Response style: Concise')
    // the stale failure is not reported either: only the latest request for the chat toasts
    await expect(page.getByRole('alert').filter({ hasText: /style/i })).toHaveCount(0)
  } finally {
    if (releaseFirstPatch) await releaseFirstPatch().catch(() => {})
    await ctx.close()
  }
})

// QA-only r3 probes for a confirmed older save and for chat-switch toasts.
test('a latest failure rolls back to a successful older save that completed while it was pending', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const patches = []
  let patchCount = 0
  let firstCompleted = 0
  let secondCompleted = 0
  let firstReleased = false
  let secondReleased = false
  let releaseFirst
  let releaseSecond
  await page.route(`**/api/sessions/${ids.s1}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    patches.push(JSON.parse(route.request().postData() || '{}'))
    patchCount += 1
    const complete = async (response, mark) => {
      await route.fulfill(response)
      mark()
    }
    if (patchCount === 1) {
      await new Promise((resolve) => {
        releaseFirst = async () => {
          if (firstReleased) return
          firstReleased = true
          await complete({ status: 200, json: { ok: true } }, () => { firstCompleted += 1 })
          resolve()
        }
      })
      return
    }
    if (patchCount === 2) {
      await new Promise((resolve) => {
        releaseSecond = async () => {
          if (secondReleased) return
          secondReleased = true
          await complete({ status: 500, json: { error: 'newer save failed' } }, () => { secondCompleted += 1 })
          resolve()
        }
      })
      return
    }
    return route.fulfill({ status: 200, json: { ok: true } })
  })
  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    const trigger = page.locator('[data-composer]').getByRole('button', { name: /^Response style:/ })
    await trigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Executive/ }).click()
    await expect.poll(() => patchCount).toBe(1)
    await trigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Concise/ }).click()
    await expect.poll(() => patchCount).toBe(2)
    await releaseFirst()
    await expect.poll(() => firstCompleted).toBe(1)
    await releaseSecond()
    await expect.poll(() => secondCompleted).toBe(1)
    expect(patches.map(Object.keys)).toEqual([['system_prompt'], ['system_prompt']])
    await expect(page.getByRole('alert').filter({ hasText: /style/i })).toBeVisible()
    await expect(trigger).toHaveAccessibleName('Response style: Executive')
  } finally {
    if (releaseFirst) await releaseFirst().catch(() => {})
    if (releaseSecond) await releaseSecond().catch(() => {})
    await ctx.close()
  }
})

test('a failed style save after switching chats shows no stale toast or rollback', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  let patchCount = 0
  let failureReleased = false
  let releaseFailure
  await page.route(`**/api/sessions/${ids.s1}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    patchCount += 1
    await new Promise((resolve) => {
      releaseFailure = async () => {
        if (failureReleased) return
        failureReleased = true
        await route.fulfill({ status: 500, json: { error: 'old chat save failed' } })
        resolve()
      }
    })
  })
  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    const oldTrigger = page.locator('[data-composer]').getByRole('button', { name: /^Response style:/ })
    await oldTrigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Executive/ }).click()
    await expect.poll(() => patchCount).toBe(1)
    const otherChat = page.getByRole('button', { name: 'Fix flaky pytest in ingestion job', exact: true })
    await otherChat.click()
    await expect(otherChat).toHaveAttribute('aria-current', 'page')
    const currentTrigger = page.locator('[data-composer]').getByRole('button', { name: /^Response style:/ })
    // the opened chat shows its own saved style (none: Default) once it has loaded, not the previous chat's for a moment
    await expect(currentTrigger).toHaveAttribute('aria-label', 'Response style: Default')
    const currentStyle = await currentTrigger.getAttribute('aria-label')
    await releaseFailure()
    await expect(currentTrigger).toHaveAttribute('aria-label', currentStyle)
    await expect(page.getByRole('alert').filter({ hasText: /style/i })).toHaveCount(0)
  } finally {
    if (releaseFailure) await releaseFailure().catch(() => {})
    await ctx.close()
  }
})

test('a failed latest style save is reported when an older save never resolves', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  let patchCount = 0
  let releaseFirst
  let firstSettled = false
  await page.route(`**/api/sessions/${ids.s1}`, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    patchCount += 1
    if (patchCount === 1) {
      await new Promise((resolve) => {
        releaseFirst = async () => {
          await route.fulfill({ status: 200, json: { ok: true } })
          firstSettled = true
          resolve()
        }
      })
      return
    }
    if (patchCount === 2) return route.fulfill({ status: 500, json: { error: 'newer save failed' } })
    return route.fulfill({ status: 200, json: { ok: true } })
  })
  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    const trigger = page.locator('[data-composer]').getByRole('button', { name: /^Response style:/ })
    await trigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Executive/ }).click()
    await expect.poll(() => patchCount).toBe(1)
    await trigger.click()
    await page.getByRole('menu', { name: 'Response style' }).getByRole('menuitemradio', { name: /Concise/ }).click()
    await expect.poll(() => patchCount).toBe(2)
    await expect(page.getByRole('alert').filter({ hasText: /style/i })).toBeVisible({ timeout: 1500 })
  } finally {
    if (releaseFirst) await releaseFirst().catch(() => {})
    await expect.poll(() => firstSettled).toBe(true)
    await ctx.close()
  }
})

// Boot race (the versions.spec "refused chat edit" CI flake): the composer is on screen while the first loads are still in flight. When the
// boot lands on a plain #/chat it opened a "new chat", which cleared the box: a draft typed meanwhile vanished and Enter sent nothing.
test('a draft typed before the first load settles survives it', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let listed = false
  await ctx.route(/\/api\/sessions(\?.*)?$/, async (route) => {
    await gate
    listed = true
    await route.fallback()
  })
  try {
    await page.goto(`${baseURL}/#/chat`)
    const box = page.getByRole('textbox', { name: 'Message' })
    await box.fill('troque o slide 3')
    release()
    await expect.poll(() => listed).toBe(true)
    // the list is in the sidebar once the boot has gone on to applyRoute (the next microtask after the list), so the draft is judged after it
    await expect(page.getByText('Ambiente local de demonstração').first()).toBeVisible()
    await expect(box).toHaveValue('troque o slide 3')
  } finally {
    release()
    await ctx.close()
  }
})


// ---- B31-4: folder picker, folder drop and ZIP accept -----------------------------------------------------------------
// /api/models is answered with page.route (archive_extensions + archive_policy, or without them = ARCHIVE_UPLOADS off).
// Every /api/chat is answered in the page by the harness shim; the wrapper below records the payload and the files sent.

async function openArchive(browser, baseURL, { variant = { theme: 'dark', mobile: false }, locale = 'en-US', archive = true } = {}) {
  const ctx = await browser.newContext(contextOptions({ ...variant, locale }))
  await ctx.addInitScript((th) => {
    try {
      localStorage.setItem('prism-theme', th)
    } catch {
      // no storage in sandboxed frames
    }
  }, variant.theme)
  await ctx.addInitScript(FETCH_SHIM)
  await ctx.addInitScript(() => {
    window.__sent = []
    const prev = window.fetch
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (/\/api\/chat$/.test(url) && init?.body instanceof FormData) {
        const files = []
        for (const f of init.body.getAll('files')) {
          const bytes = new Uint8Array(await f.arrayBuffer())
          let latin1 = ''
          for (const b of bytes) latin1 += String.fromCharCode(b)
          files.push({ name: f.name, size: f.size, latin1 })
        }
        window.__sent.push({ payload: JSON.parse(init.body.get('payload')), files })
      }
      return prev(input, init)
    }
  })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  if (archive) {
    await page.route('**/api/models', (r) => r.fulfill({ json: { ...JSON.parse(loadFixtures().routes['GET /api/models'].body), archive_extensions: ['zip'], archive_policy: ARCHIVE_POLICY } }))
  }
  await SCREENS.welcome(page, baseURL, ids)
  return { ctx, page, errors, box: page.getByRole('textbox', { name: 'Message' }) }
}

const folderItem = (page, name = 'Attach folder') => plusMenu(page).getByRole('menuitem', { name })
const confirmBox = (page) => page.getByTestId('bundle-confirm')

// the "+" menu's folder entry opens the directory picker; the chooser takes the folder on disk
async function pickFolder(page, dir, name = 'Attach folder') {
  await plusButton(page).click()
  const chooser = page.waitForEvent('filechooser')
  await folderItem(page, name).click()
  await (await chooser).setFiles(dir)
}

test('B31-4: with archives off there is no folder entry and the picker takes no .zip', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await openArchive(browser, baseURL, { archive: false })
  await plusButton(page).click()
  await expect(plusMenu(page).getByRole('menuitem', { name: 'Attach folder' })).toHaveCount(0)
  const chooser = page.waitForEvent('filechooser')
  await plusMenu(page).getByRole('menuitem', { name: 'Attach documents' }).click()
  expect(await (await chooser).element().getAttribute('accept')).not.toContain('.zip')
  await expect(page.getByTestId('composer-folder-input')).toHaveCount(0)
  expect(errors).toEqual([])
  await ctx.close()
})

test('B31-4: attach a folder: one confirm line with counts, the skipped list with reasons, one ZIP of relative paths is sent', async ({ browser, baseURL }) => {
  const folder = makeFolder('proj', MIXED)
  try {
    const { ctx, page, box, errors } = await openArchive(browser, baseURL)
    await pickFolder(page, folder.dir)
    // 4 files are read (logo.png goes to the model as an image: 37 bytes in all); .env, node_modules, .git and data.bin are not
    await expect(confirmBox(page).getByTestId('bundle-confirm-line')).toHaveText('4 files will be sent, 4 skipped · 37 B')
    await expect(page.getByRole('button', { name: 'Remove proj.zip' })).toHaveCount(0) // nothing is attached before the answer
    await confirmBox(page).getByRole('button', { name: 'See list' }).click()
    const list = confirmBox(page).getByRole('list')
    await expect(list).not.toContainText('logo.png')
    await expect(list).toContainText('Looks like a secret (keys, .env): never read')
    await expect(list).toContainText('Ignored folder (node_modules, .git, build…)')
    await expect(list).toContainText('File type not supported')
    await confirmBox(page).getByRole('button', { name: 'Attach', exact: true }).click()
    await expect(confirmBox(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Remove proj.zip' })).toBeVisible()
    await box.fill('what is in here?')
    await page.locator('button[title="Send"]').click()
    await expect.poll(() => page.evaluate(() => window.__sent.length)).toBe(1)
    const sent = await page.evaluate(() => window.__sent[0])
    expect(sent.files.map((f) => f.name)).toEqual(['proj.zip'])
    expect(sent.payload.bundleOrigin).toEqual(['folder'])
    // the zip holds the relative paths of the four files and nothing else: no skipped name, no path of the disk
    for (const kept of ['a.md', 'src/b.ts', 'docs/readme.txt', 'logo.png']) expect(sent.files[0].latin1).toContain(kept)
    for (const gone of ['.env', 'node_modules', '.git', 'data.bin', 'prism-b31-', folder.dir]) expect(sent.files[0].latin1).not.toContain(gone)
    // the sent message carries the chip with its counts; the popover names every skipped file with its reason
    const chip = page.getByRole('button', { name: /proj\.zip.*4 read.*4 skipped/ })
    await expect(chip).toContainText('4 read')
    await expect(chip).toContainText('4 skipped')
    await chip.click()
    const panel = page.getByRole('region', { name: 'Not read in proj.zip (4)' })
    await expect(panel).toContainText('data.bin')
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)
    await page.evaluate(() => {
      window.__sse.push({ type: 'done' })
      window.__sse.end()
    })
    expect(errors).toEqual([])
    await ctx.close()
  } finally {
    folder.cleanup()
  }
})

test('B31-4: keyboard only: the menu entry, the confirm buttons and Esc', async ({ browser, baseURL }) => {
  const folder = makeFolder('kb', { 'a.md': 'x\n', 'b.png': 'p' })
  try {
    const { ctx, page, errors } = await openArchive(browser, baseURL)
    await plusButton(page).focus()
    await page.keyboard.press('Enter')
    const items = plusMenu(page).getByRole('menuitem')
    await expect(items.first()).toBeFocused()
    while (!(await folderItem(page).evaluate((el) => el === document.activeElement))) await page.keyboard.press('ArrowDown')
    const chooser = page.waitForEvent('filechooser')
    await page.keyboard.press('Enter')
    await (await chooser).setFiles(folder.dir)
    // the Attach button takes the focus: Enter attaches
    await expect(confirmBox(page).getByRole('button', { name: 'Attach', exact: true })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('button', { name: 'Remove kb.zip' })).toBeVisible()
    // a second folder, cancelled with Esc: nothing is attached for it
    const again = makeFolder('kb2', { 'c.md': 'y\n' })
    try {
      await pickFolder(page, again.dir)
      await expect(confirmBox(page)).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(confirmBox(page)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Remove kb2.zip' })).toHaveCount(0)
    } finally {
      again.cleanup()
    }
    expect(errors).toEqual([])
    await ctx.close()
  } finally {
    folder.cleanup()
  }
})

test('B31-4: a folder with nothing readable is refused with the reason, and sends nothing', async ({ browser, baseURL }) => {
  const folder = makeFolder('empty', { 'logo.bmp': 'p', '.env': 'K=v\n' })
  try {
    const { ctx, page, errors } = await openArchive(browser, baseURL)
    await pickFolder(page, folder.dir)
    await expect(page.getByRole('alert').filter({ hasText: 'No readable files in this folder' })).toBeVisible()
    await expect(confirmBox(page)).toHaveCount(0)
    await page.getByRole('button', { name: 'Dismiss' }).click()
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  } finally {
    folder.cleanup()
  }
})

test('B31-4: a picked .zip is accepted and travels as a zip origin', async ({ browser, baseURL }) => {
  const { ctx, page, box, errors } = await openArchive(browser, baseURL)
  await plusButton(page).click()
  const chooser = page.waitForEvent('filechooser')
  await plusMenu(page).getByRole('menuitem', { name: 'Attach documents' }).click()
  const fc = await chooser
  expect(await fc.element().getAttribute('accept')).toContain('.zip')
  await fc.setFiles({ name: 'bundle.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'latin1') })
  await expect(page.getByRole('button', { name: 'Remove bundle.zip' })).toBeVisible()
  await box.fill('open it')
  await page.locator('button[title="Send"]').click()
  await expect.poll(() => page.evaluate(() => window.__sent.length)).toBe(1)
  expect(await page.evaluate(() => window.__sent[0].payload.bundleOrigin)).toEqual(['zip'])
  await page.evaluate(() => {
    window.__sse.push({ type: 'done' })
    window.__sse.end()
  })
  expect(errors).toEqual([])
  await ctx.close()
})

test('B31-4: dropping a folder walks it (readEntries until empty) and asks once; dropping files still attaches them', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await openArchive(browser, baseURL)
  await page.evaluate(() => {
    const file = (name, text) => ({ isFile: true, isDirectory: false, name, file: (ok) => ok(new File([text], name)) })
    const dir = (name, pages) => ({ isFile: false, isDirectory: true, name, createReader() { let i = 0; return { readEntries: (ok) => ok(pages[i++] || []) } } })
    // 120 files come in two batches, then an empty one; plus a nested folder and an image
    const first = Array.from({ length: 100 }, (_, i) => file(`n${String(i).padStart(3, '0')}.md`, 'x'))
    const second = [...Array.from({ length: 20 }, (_, i) => file(`m${String(i).padStart(3, '0')}.md`, 'x')), dir('sub', [[file('deep.ts', 'y')]]), file('pic.bmp', 'p')]
    const root = dir('dropped', [first, second])
    const ev = new Event('drop', { bubbles: true, cancelable: true })
    const items = [{ kind: 'file', webkitGetAsEntry: () => root, getAsFile: () => null }]
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [{ name: 'dropped' }], items } })
    document.querySelector('[data-tour="composer"]').dispatchEvent(ev)
  })
  // 121 readable files, capped at the server's 50: 71 are listed as over the limit, the image as not read
  await expect(confirmBox(page).getByTestId('bundle-confirm-line')).toContainText('50 files will be sent, 72 skipped')
  await confirmBox(page).getByRole('button', { name: 'Attach', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Remove dropped.zip' })).toBeVisible()
  // plain files dropped together with nothing else still attach as before
  await page.evaluate(() => {
    const ev = new Event('drop', { bubbles: true, cancelable: true })
    const f = new File(['a,b\n1,2\n'], 'plain.csv', { type: 'text/csv' })
    Object.defineProperty(ev, 'dataTransfer', { value: { types: ['Files'], files: [f], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isFile: true, isDirectory: false, name: 'plain.csv' }), getAsFile: () => f }] } })
    document.querySelector('[data-tour="composer"]').dispatchEvent(ev)
  })
  await expect(page.getByRole('button', { name: 'Remove plain.csv' })).toBeVisible()
  expect(errors).toEqual([])
  await ctx.close()
})

// the server's refusal arrives as an SSE error whose text is a code: the bubble shows the copy in the user's language
for (const [locale, plusName, attach, copy] of [
  ['en-US', 'Add files and more', 'Attach documents', 'This ZIP expands far beyond its size, so it was refused.'],
  ['pt-BR', 'Adicionar arquivos e mais', 'Anexar documentos', 'Este ZIP se expande muito além do seu tamanho e foi recusado.'],
  ['es-ES', 'Añadir archivos y más', 'Adjuntar documentos', 'Este ZIP se expande mucho más allá de su tamaño y fue rechazado.'],
]) {
  test(`B31-4: a refused archive (zip_bomb) is explained in words (${locale})`, async ({ browser, baseURL }) => {
    const { ctx, page, errors } = await openArchive(browser, baseURL, { locale })
    const box = page.locator('[data-composer] textarea')
    await page.getByRole('button', { name: plusName }).click()
    const chooser = page.waitForEvent('filechooser')
    await page.getByRole('menuitem', { name: attach }).click()
    await (await chooser).setFiles({ name: 'bomb.zip', mimeType: 'application/zip', buffer: Buffer.from('PK\x05\x06' + '\0'.repeat(18), 'latin1') })
    await box.fill('x')
    await page.locator('button[title="Send"], button[title="Enviar"]').first().click()
    await expect.poll(() => page.evaluate(() => !!window.__sse)).toBe(true)
    await page.evaluate(() => {
      window.__sse.push({ type: 'error', error: 'zip_bomb', code: 'zip_bomb' })
      window.__sse.push({ type: 'done' })
      window.__sse.end()
    })
    await expect(page.getByText(copy)).toBeVisible()
    await expect(page.getByText('zip_bomb')).toHaveCount(0)
    expect(errors).toEqual([])
    await ctx.close()
  })
}

test('B31-4: the folder surfaces pass axe in both themes (confirm line, skipped list, chip popover)', async ({ browser, baseURL }) => {
  const folder = makeFolder('proj', MIXED)
  try {
    for (const theme of ['light', 'dark']) {
      const { ctx, page, box } = await openArchive(browser, baseURL, { variant: { theme, mobile: false } })
      await pickFolder(page, folder.dir)
      await confirmBox(page).getByRole('button', { name: 'See list' }).click()
      await expect(confirmBox(page).getByRole('list')).toBeVisible()
      await page.evaluate(() => document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).forEach((a) => a.finish()))
      const shots = process.env.B31_SHOTS
      if (shots) await page.screenshot({ path: `${shots}/composer-confirm-${theme}.png`, clip: await page.locator('[data-composer]').boundingBox() })
      let r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => v.id), `confirm ${theme}`).toEqual([])
      await confirmBox(page).getByRole('button', { name: 'Attach', exact: true }).click()
      await box.fill('read it')
      await page.locator('button[title="Send"]').click()
      const chip = page.getByRole('button', { name: /proj\.zip.*4 read.*4 skipped/ })
      await chip.click()
      await expect(page.getByRole('region', { name: 'Not read in proj.zip (4)' })).toBeVisible()
      await page.evaluate(() => document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).forEach((a) => a.finish()))
      if (shots) await page.screenshot({ path: `${shots}/message-chip-popover-${theme}.png`, clip: { x: 0, y: 0, width: 1440, height: 520 } })
      r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
      expect(r.violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => v.id), `chip ${theme}`).toEqual([])
      await ctx.close()
    }
  } finally {
    folder.cleanup()
  }
})

test.describe("qa-mobile-tools-44", () => {
  // From QA review r1 of W1-6: on a touch screen (coarse pointer) the Tools
  // trigger is a 44 x 44 px target; with a mouse it keeps a compact 36 px height.
  // Since W1-3 the trigger lives in the composer (a pill with the icon stack).

  const { ids } = loadFixtures()

  // The chat route paints the composer once in the welcome layout and again in the thread layout (ChatView renders
  // it in two places), so the first button is replaced a moment after it is first visible and boundingBox() of a
  // replaced node is null. Measure the live element atomically, and only once the box stops changing.
  async function settledBox(page, locator) {
    let box = null
    await expect
      .poll(async () => {
        const read = () => locator.evaluate((el) => (el.isConnected ? JSON.stringify(el.getBoundingClientRect()) : null)).catch(() => null)
        const a = await read()
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        const b = await read()
        box = a && a === b ? JSON.parse(b) : null
        return box !== null
      })
      .toBe(true)
    return box
  }

  test('the mobile Tools target is at least 44 by 44 CSS pixels', async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: true })
    const page = await ctx.newPage()
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const tools = page.locator('[data-composer] button[title="Tools"]')
    await expect(tools).toBeVisible()
    const box = await settledBox(page, tools)
    expect(box.width).toBeGreaterThanOrEqual(44)
    expect(box.height).toBeGreaterThanOrEqual(44)
    await ctx.close()
  })

  test('with a mouse (fine pointer) the Tools target keeps its compact 36 px height', async ({ browser, baseURL }) => {
    const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
    const page = await ctx.newPage()
    await page.goto(`${baseURL}/#/chat/${ids.s1}`)
    const tools = page.locator('[data-composer] button[title="Tools"]')
    await expect(tools).toBeVisible()
    const box = await settledBox(page, tools)
    expect(box.width).toBeGreaterThanOrEqual(36)
    expect(box.height).toBeGreaterThanOrEqual(36)
    expect(box.height).toBeLessThan(44)
    await ctx.close()
  })
})
