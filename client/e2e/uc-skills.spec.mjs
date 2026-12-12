// SK2: the user side of Unity Catalog skills, in the browser (recorded fixtures, /api/skills answered here).
// Settings > Skills lists the released skills with the access state and a mode select; "/" offers only the skills the caller can read
// and has not switched off; the composer picker overrides a skill for this chat only; a chat that does not exist yet keeps the pick
// for its first message. Set SK2_SHOTS=<absolute dir> to also save dark-theme screenshots (before/after evidence).
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, newVariantContext, SCREENS, AXE_TAGS, clickSettings } from './lib.mjs'

const { ids } = loadFixtures()
const SHOTS = process.env.SK2_SHOTS || ''

const uc = (over) => ({ skillName: 's', title: 'T', description: 'd', access: 'ok', mode: 'manual', sessionMode: null, effective: 'manual', capped: false, changed: false, ...over })
const LIST = [
  uc({ id: 11, skillName: 'sales-review', title: 'Sales review', description: 'Reviews a sales deck against the playbook', mode: 'auto', effective: 'auto' }),
  uc({ id: 12, skillName: 'brand-voice', title: 'Brand voice', description: 'Rewrites copy in the brand voice', capped: true }),
  uc({ id: 13, skillName: 'hr-policy', title: 'HR policy', description: 'Answers from the HR handbook', mode: 'off', effective: 'off' }),
  uc({ id: 14, skillName: 'finance-close', title: 'Finance close', description: undefined, access: 'denied' }),
]

async function setup(browser, baseURL, { session = false } = {}) {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const calls = { put: [], patch: [], skillsUrls: [] }
  await page.route('**/api/skills**', (r) => {
    const req = r.request()
    if (req.method() === 'GET') {
      calls.skillsUrls.push(req.url())
      return r.fulfill({ json: { skills: [], uc: LIST, isAdmin: false } })
    }
    return r.fallback()
  })
  await page.route('**/api/skills/uc/*/mode', (r) => {
    calls.put.push({ url: r.request().url(), body: r.request().postDataJSON() })
    return r.fulfill({ json: { ok: true } })
  })
  await page.route(`**/api/sessions/${ids.s1}`, (r) => {
    if (r.request().method() === 'PATCH') {
      calls.patch.push(r.request().postDataJSON())
      return r.fulfill({ json: { ok: true } })
    }
    return r.fallback()
  })
  if (session) {
    await SCREENS['chat-rich'](page, baseURL, ids)
  } else {
    await SCREENS.welcome(page, baseURL, ids)
  }
  return { ctx, page, errors, calls }
}
const shot = async (page, name) => {
  if (SHOTS) await page.waitForTimeout(500) // let the fade-in animations finish
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
async function openSkillsTab(page) {
  await clickSettings(page)
  await page.getByRole('button', { name: 'Skills', exact: true }).first().click()
  await expect(page.locator('[data-uc-skills-user]')).toBeVisible()
}

test('Settings > Skills lists the released skills with access and mode; denied is greyed and disabled; changing a mode saves it', async ({ browser, baseURL }) => {
  const { ctx, page, errors, calls } = await setup(browser, baseURL)
  await openSkillsTab(page)
  const rows = page.locator('[data-uc-skill]')
  await expect(rows).toHaveCount(4)
  await expect(rows.nth(0)).toContainText('You have access')
  await expect(rows.nth(3)).toContainText('No access in Unity Catalog')
  await expect(rows.nth(3).getByRole('combobox')).toBeDisabled()
  await expect(rows.nth(3)).not.toContainText('Finance close description')
  // the author's cap: no Automatic option for a skill that disables model invocation
  await expect(rows.nth(1).getByRole('combobox').locator('option')).toHaveText(['Manual', 'Off'])
  await expect(rows.nth(1)).toContainText('The author allows manual use only.')
  await shot(page, 'after-settings-skills')
  await rows.nth(2).getByRole('combobox').selectOption('manual')
  await expect.poll(() => calls.put.length).toBe(1)
  expect(calls.put[0].url).toMatch(/\/api\/skills\/uc\/13\/mode$/)
  expect(calls.put[0].body).toEqual({ mode: 'manual' })
  const a11y = await new AxeBuilder({ page }).withTags(AXE_TAGS).include('[data-uc-skills-user]').analyze()
  expect(a11y.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([])
  expect(errors).toEqual([])
  await ctx.close()
})

test('"/" offers the readable skills that are not off, by name; a denied or off skill is not in the menu', async ({ browser, baseURL }) => {
  const { ctx, page, errors } = await setup(browser, baseURL)
  const box = page.getByRole('textbox', { name: 'Message' })
  await box.fill('/')
  const menu = page.getByRole('listbox', { name: 'Commands' })
  await expect(menu.getByRole('option', { name: /sales-review/ })).toBeVisible()
  await expect(menu.getByRole('option', { name: /brand-voice/ })).toBeVisible()
  await expect(menu.getByRole('option', { name: /hr-policy/ })).toHaveCount(0)
  await expect(menu.getByRole('option', { name: /finance-close/ })).toHaveCount(0)
  await box.fill('/-') // only the skills carry a hyphen: the menu shows just them
  await expect(menu.getByRole('option')).toHaveCount(2)
  await shot(page, 'after-slash-menu')
  await box.fill('/brand')
  await box.press('Enter')
  await expect(page.getByRole('list', { name: 'Skills for this message' })).toContainText('brand-voice')
  expect(errors).toEqual([])
  await ctx.close()
})

test('the composer picker overrides a skill for an open chat only (PATCH skillModes) and offers "my default"', async ({ browser, baseURL }) => {
  const { ctx, page, errors, calls } = await setup(browser, baseURL, { session: true })
  expect(calls.skillsUrls.some((u) => u.includes(`sessionId=${ids.s1}`))).toBe(true)
  await page.getByRole('button', { name: 'Unity Catalog skills in this chat' }).click()
  const panel = page.getByRole('dialog', { name: 'Skills in this chat' })
  await expect(panel).toBeVisible()
  await expect(panel.locator('[data-uc-picker-item]')).toHaveCount(3) // the denied skill is not offered
  await shot(page, 'after-composer-picker')
  await panel.locator('[data-uc-picker-item="11"]').getByRole('combobox').selectOption('off')
  await expect.poll(() => calls.patch.length).toBe(1)
  expect(calls.patch[0]).toEqual({ skillModes: { 11: 'off' } })
  await panel.locator('[data-uc-picker-item="11"]').getByRole('combobox').selectOption('inherit')
  await expect.poll(() => calls.patch.length).toBe(2)
  expect(calls.patch[1]).toEqual({ skillModes: {} })
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(page.getByRole('button', { name: 'Unity Catalog skills in this chat' })).toBeFocused()
  expect(errors).toEqual([])
  await ctx.close()
})

test('an answer that applied a UC skill discloses it with the approved version', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  await page.route('**/api/skills**', (r) => (r.request().method() === 'GET' ? r.fulfill({ json: { skills: [], uc: [], isAdmin: false } }) : r.fallback()))
  await page.route(`**/api/sessions/${ids.s1}/messages`, async (r) => {
    const res = await r.fetch()
    const body = await res.json()
    const list = Array.isArray(body) ? body : body.messages
    const last = [...list].reverse().find((m) => m.role === 'assistant')
    last.uc_skills = [{ id: 11, name: 'uc:main.skills/sales-review', title: 'Sales review', sha256: 'abcdef0123456789' }]
    await r.fulfill({ json: body })
  })
  await SCREENS['chat-rich'](page, baseURL, ids)
  const disclosure = page.locator('[data-uc-applied]').first()
  await expect(disclosure).toContainText('Unity Catalog skill applied: Sales review')
  await expect(disclosure).toHaveAttribute('title', /approved version abcdef01/)
  await shot(page, 'after-answer-disclosure')
  await ctx.close()
})

test('a new chat does not send the previous chat’s skill overrides while its list is loading', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  const skillsUrls = []
  let holdNewList = false
  let newListRequested = false
  let releaseNewList
  const newListGate = new Promise((resolve) => {
    releaseNewList = resolve
  })

  await page.route('**/api/skills**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const url = new URL(route.request().url())
    const sessionId = url.searchParams.get('sessionId')
    skillsUrls.push(url.toString())
    if (sessionId === ids.s1) {
      const sessionSkills = LIST.map((s) => (s.id === 11 ? { ...s, sessionMode: 'auto', effective: 'auto' } : s))
      return route.fulfill({ json: { skills: [], uc: sessionSkills, isAdmin: false } })
    }
    if (!sessionId && holdNewList) {
      newListRequested = true
      await newListGate
      return route.fulfill({ json: { skills: [], uc: LIST.map((s) => (s.id === 11 ? { ...s, mode: 'off', effective: 'off' } : s)), isAdmin: false } })
    }
    return route.fulfill({ json: { skills: [], uc: LIST, isAdmin: false } })
  })

  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    await expect.poll(() => skillsUrls.some((url) => url.includes(`sessionId=${ids.s1}`))).toBe(true)
    await page.getByRole('button', { name: 'Unity Catalog skills in this chat' }).click()
    await expect(page.locator('[data-uc-picker-item="11"] select')).toHaveValue('auto')
    await page.keyboard.press('Escape')

    holdNewList = true
    await page.getByRole('button', { name: 'New chat', exact: true }).click()
    await expect.poll(() => newListRequested).toBe(true)

    await page.evaluate(() => {
      const fetchBeforeCapture = window.fetch
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input.url
        if (url.endsWith('/api/chat') && init?.body instanceof FormData) {
          window.__ucSkillsFirstPayload = JSON.parse(init.body.get('payload'))
        }
        return fetchBeforeCapture(input, init)
      }
    })
    await page.locator('textarea').first().fill('Start a clean chat')
    await page.locator('button[title="Send"]').click()
    await expect.poll(() => page.evaluate(() => window.__ucSkillsFirstPayload ?? null)).not.toBeNull()
    const payload = await page.evaluate(() => window.__ucSkillsFirstPayload)
    expect(payload).not.toHaveProperty('skillModes')
    // the fixture server has no /api/chat turn to finish: stop it so the composer (and its picker) is enabled again. A Stop on a new chat waits
    // for the server's word (a run it may already have accepted must be cancelled, not dropped), so the fake stream ends the way a server's does
    // when it has no run: the connection closes.
    await page.locator('button[title="Stop"]').click()
    await page.evaluate(() => window.__sse.end())

    releaseNewList()
    await page.getByRole('button', { name: 'Unity Catalog skills in this chat' }).click()
    await expect(page.locator('[data-uc-picker-item="11"] select')).toHaveValue('inherit')
    await page.keyboard.press('Escape')
  } finally {
    releaseNewList()
    await ctx.close()
  }
})

test('a new chat does not show a previous chat’s auto skill in the "/" menu while its list is loading', async ({ browser, baseURL }) => {
  const ctx = await newVariantContext(browser, { theme: 'dark', mobile: false })
  const page = await ctx.newPage()
  let holdNewList = false
  let newListRequested = false
  let releaseNewList
  const newListGate = new Promise((resolve) => {
    releaseNewList = resolve
  })
  const previousChat = LIST.map((s) => (s.id === 11 ? { ...s, sessionMode: 'auto', effective: 'auto' } : s))
  const newChat = LIST.map((s) => (s.id === 11 ? { ...s, mode: 'off', effective: 'off' } : s))

  await page.route('**/api/skills**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    const url = new URL(route.request().url())
    const sessionId = url.searchParams.get('sessionId')
    if (sessionId === ids.s1) return route.fulfill({ json: { skills: [], uc: previousChat, isAdmin: false } })
    if (!sessionId && holdNewList) {
      newListRequested = true
      await newListGate
      return route.fulfill({ json: { skills: [], uc: newChat, isAdmin: false } })
    }
    return route.fulfill({ json: { skills: [], uc: newChat, isAdmin: false } })
  })

  try {
    await SCREENS['chat-rich'](page, baseURL, ids)
    await page.getByRole('button', { name: 'Unity Catalog skills in this chat' }).click()
    await expect(page.locator('[data-uc-picker-item="11"] select')).toHaveValue('auto')
    await page.keyboard.press('Escape')

    holdNewList = true
    await page.getByRole('button', { name: 'New chat', exact: true }).click()
    await expect.poll(() => newListRequested).toBe(true)
    const box = page.getByRole('textbox', { name: 'Message' })
    await box.fill('/')
    const menu = page.getByRole('listbox', { name: 'Commands' })
    await expect(menu.getByRole('option', { name: /sales-review/ })).toHaveCount(0)

    releaseNewList()
    await expect(menu.getByRole('option', { name: /sales-review/ })).toHaveCount(0)
  } finally {
    releaseNewList()
    await ctx.close()
  }
})
