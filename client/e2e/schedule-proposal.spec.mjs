// Scheduled tasks, the proposal card in the chat (sched-t6, design-schedules-jobs.md 14.3 T6): the card shows the cadence label, the next run and the prompt,
// carries the financial notice (R12-4) and has "Schedule" and "Not now". NOTHING is written until the click (counted as requests). While the owner is not
// authorized the click opens the sign-in window and saves the schedule (sched-g-t5; the window, the banners and "Turn off" are proven in schedules-grant.spec.mjs). The block is served from a persisted message with page.route, which is
// the same render path a streamed, a continued and a regenerated answer reach (the three server routes are proven in server/domains/chat/turnScheduleProposal.test.ts).
//
//   E2E_PORT=<free port> CI=1 npx playwright test client/e2e/schedule-proposal.spec.mjs
import { test, expect } from '@playwright/test'
import { mkdirSync } from 'node:fs'
import AxeBuilder from '@axe-core/playwright'
import { loadFixtures, newVariantContext, AXE_TAGS } from './lib.mjs'

const fx = loadFixtures()
const { ids } = fx
const sessionBody = (id) => JSON.parse(fx.routes[`GET /api/sessions/${id}/messages`].body)
const MODEL = sessionBody(ids.s1).messages[1].model
const SHOTS = process.env.SCHED_T6_SHOTS || ''

const GRANT = (over = {}) => ({ state: 'active', capability: 'ok', ...over })
const PROPOSAL = (over = {}) => ({
  type: 'schedule-proposal',
  proposalId: '11111111-1111-4111-8111-111111111111',
  name: 'Weekly sales summary',
  prompt: 'Summarise last week sales by region and flag the biggest drops.',
  cadence: { freq: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'America/Sao_Paulo' },
  cadenceLabel: 'Every Monday at 08:00 (America/Sao_Paulo)',
  nextRunAt: '2026-12-21T11:00:00.000Z',
  language: 'en',
  ...over,
})
const assistant = (id, content, more = {}) => ({
  id: String(id), role: 'assistant', content, attachments: null, model: MODEL, prompt_tokens: 120, completion_tokens: 80, blocks: null, tool_calls: null,
  created_at: '2026-11-17T07:09:00.000Z', media_processing: null, intent_classify: null, reasoning: null, ...more,
})

async function open(browser, { block = PROPOSAL(), grant = GRANT(), accept = { status: 201, body: { id: '5', status: 'active', needsActivation: false } }, theme = 'dark', uiLang = 'en' } = {}) {
  const ctx = await newVariantContext(browser, { theme, mobile: false })
  await ctx.addInitScript((l) => localStorage.setItem('prism-ui-lang', l), uiLang)
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  const s = { accepts: [], grantGets: 0, writes: 0, grant }
  await page.route('**/api/schedules/grant', (r) => {
    s.grantGets++
    return r.fulfill({ json: s.grant })
  })
  await page.route('**/api/schedules/proposals/accept', async (r) => {
    s.accepts.push(JSON.parse(r.request().postData() || '{}'))
    return r.fulfill({ status: accept.status, contentType: 'application/json', body: JSON.stringify(accept.body) })
  })
  // any other schedule write would be a bug: it is counted, not answered
  await page.route('**/api/schedules', (r) => {
    if (r.request().method() !== 'GET') s.writes++
    return r.fulfill({ json: [] })
  })
  await ctx.route('https://adb-1.example.net/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>stub</title>' }))
  const body = sessionBody(ids.s3)
  body.messages = [body.messages[0], assistant(920, 'Here is the proposal.\n\n{{block:0}}', { blocks: [block] })]
  await page.route(`**/api/sessions/${ids.s3}/messages`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }))
  await page.goto(`/#/chat/${ids.s3}`)
  const card = page.getByTestId('schedule-proposal')
  await expect(card).toBeVisible()
  return { ctx, page, card, s, errors }
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(700) // the message's fade-in
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const noJobWords = (text) => expect(text).not.toMatch(/\b(jobs?|notebooks?|workflows?)\b/i)

test('the card shows the label, the next run, the prompt and the financial notice; nothing is written on render', async ({ browser }) => {
  const { ctx, page, card, s, errors } = await open(browser)
  await expect(card).toContainText('Weekly sales summary')
  await expect(card).toContainText('Every Monday at 08:00')
  await expect(card).toContainText('Next run')
  // sched-g-journey-fix: the next run is a human line (a day, a time, a zone name), never the zone id
  await expect(card).toContainText(/8:00 AM \(Brasilia Time\)/)
  expect(await card.innerText()).not.toMatch(/America\/Sao_Paulo/)
  await expect(card).toContainText('Summarise last week sales by region')
  await expect(card.getByTestId('schedule-proposal-notice')).toContainText(/uses AI/i)
  await expect(card.getByTestId('schedule-proposal-notice')).toContainText(/your name/i)
  await expect(card.getByRole('button', { name: 'Schedule', exact: true })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Not now', exact: true })).toBeVisible()
  noJobWords(await card.innerText())
  await expect(card.getByRole('button', { name: 'Schedule', exact: true })).toBeEnabled() // the card has settled
  expect(s.accepts).toHaveLength(0)
  expect(s.writes).toBe(0)
  await shot(page, 'card-dark-en')
  expect(errors).toEqual([])
  await ctx.close()
})

test('the full prompt remains visible before the user confirms it', async ({ browser }) => {
  const prompt = Array.from({ length: 10 }, (_, i) => `Action ${i + 1}: summarize the source data and report the findings.`).join('\n')
  const { ctx, page, card } = await open(browser, { block: PROPOSAL({ prompt }) })
  const promptElement = card.locator('p').first()
  const metrics = await promptElement.evaluate((el) => ({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight }))
  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight)
  await expect(card).toContainText('Action 10: summarize') // the last line is on screen, not behind a clamp
  if (SHOTS) await shot(page, 'card-long-prompt')
  await ctx.close()
})

test('light theme and Portuguese copy render the same card', async ({ browser }) => {
  const { ctx, page, card, s } = await open(browser, { theme: 'light', uiLang: 'pt-BR', block: PROPOSAL({ cadenceLabel: 'Toda segunda-feira às 08:00 (America/Sao_Paulo)', language: 'pt' }) })
  await expect(card.getByRole('button', { name: 'Agendar', exact: true })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Agora não', exact: true })).toBeVisible()
  noJobWords(await card.innerText())
  expect(s.accepts).toHaveLength(0)
  await shot(page, 'card-light-pt')
  await ctx.close()
})

test('pt-BR proposal card uses the exact §15.5 labels and notice (from QA), light and dark', async ({ browser }) => {
 for (const theme of ['light', 'dark']) {
  const { ctx, page, card } = await open(browser, {
    theme,
    uiLang: 'pt-BR',
    block: PROPOSAL({
      name: 'Preço do bitcoin',
      prompt: 'Qual o preço do bitcoin agora? Devo comprar ou vender?',
      cadence: { freq: 'hourly', minute: 0, tz: 'America/Sao_Paulo' },
      cadenceLabel: 'A cada hora no minuto 00 (America/Sao_Paulo)', // the server's long label: the card must not print it
      language: 'pt',
      tools: ['web_search'], // §15.5's example question uses web search; the line is said only then (the cost line is always said)
    }),
  })
  expect.soft(await card.getByText('Agendamento', { exact: true }).count()).toBe(1)
  expect.soft(await card.getByText('Pergunta:', { exact: true }).count()).toBe(1)
  expect.soft(await card.getByText('Frequência:', { exact: true }).count()).toBe(1)
  await expect.soft(card.getByText('A cada hora', { exact: true })).toBeVisible()
  const text = await card.innerText()
  expect.soft(text).toMatch(/Próxima execução:\s*(hoje|amanhã|[a-zç-]+-feira|sábado|domingo)[^\n]* às \d\d:\d\d \(horário de Brasília\)/)
  expect.soft(text).not.toMatch(/no minuto|America\/Sao_Paulo/)
  await expect.soft(card.getByRole('button', { name: 'Agora não', exact: true })).toBeVisible()
  await expect.soft(card.getByTestId('schedule-proposal-notice')).toHaveText('Usa busca na web. Cada execução consome IA no seu nome.')
  noJobWords(text)
  await expect(card.getByRole('button', { name: 'Agendar', exact: true })).toBeEnabled()
  if (SHOTS) await shot(page, `card-bitcoin-pt-${theme}`)
  await ctx.close()
 }
})

test('the notice names web search only when the turn used it; the cost line is always there', async ({ browser }) => {
  const a = await open(browser, { uiLang: 'pt-BR', block: PROPOSAL({ language: 'pt' }) })
  await expect(a.card.getByTestId('schedule-proposal-notice')).toHaveText('Cada execução consome IA no seu nome.')
  await a.ctx.close()
  const b = await open(browser, { uiLang: 'en', block: PROPOSAL({ tools: ['web_search'] }) })
  await expect(b.card.getByTestId('schedule-proposal-notice')).toHaveText('Uses web search. Each run uses AI in your name.')
  await b.ctx.close()
})

test('the click with an active authorization saves it once and the card says it is scheduled', async ({ browser }) => {
  const { ctx, page, card, s } = await open(browser)
  await card.getByRole('button', { name: 'Schedule', exact: true }).click()
  await expect(card.getByRole('status')).toContainText(/scheduled/i)
  expect(s.accepts).toHaveLength(1)
  expect(s.accepts[0]).toEqual({ proposalId: '11111111-1111-4111-8111-111111111111' }) // only the server's id: no text, no cadence
  await expect(page.getByRole('dialog')).toHaveCount(0) // no activation dialog in the flow any more
  await expect(card.getByRole('button', { name: 'Schedule', exact: true })).toHaveCount(0) // no second click
  await shot(page, 'card-scheduled-dark')
  await ctx.close()
})

test('refusals: a block below the floor or over the limit shows a clear message and cannot be sent', async ({ browser }) => {
  for (const [code, re] of [['schedule_too_frequent', /too (often|frequent)|at most once an hour|every hour/i], ['schedule_limit', /limit|too many/i]]) {
    const { ctx, page, card, s } = await open(browser, { block: PROPOSAL({ refusal: code, nextRunAt: null }) })
    await expect(card.getByRole('alert')).toContainText(re)
    await expect(card.getByRole('button', { name: 'Schedule', exact: true })).toHaveCount(0)
    noJobWords(await card.innerText())
    if (code === 'schedule_limit') await shot(page, 'card-refused-dark')
    expect(s.accepts).toHaveLength(0)
    await ctx.close()
  }
})

test('the server refusing at click time (the limit moved) is shown on the card', async ({ browser }) => {
  const { ctx, card, s } = await open(browser, { accept: { status: 409, body: { error: 'schedule_limit', code: 'schedule_limit' } } })
  await card.getByRole('button', { name: 'Schedule', exact: true }).click()
  await expect(card.getByRole('alert')).toContainText(/limit|too many/i)
  expect(s.accepts).toHaveLength(1)
  await ctx.close()
})

test('an expired or used proposal (410) is explained on the card', async ({ browser }) => {
  for (const code of ['proposal_expired', 'proposal_used']) {
    const { ctx, card } = await open(browser, { accept: { status: 410, body: { error: code, code } } })
    await card.getByRole('button', { name: 'Schedule', exact: true }).click()
    await expect(card.getByRole('alert')).toContainText(code === 'proposal_expired' ? /expired/i : /already used/i)
    await ctx.close()
  }
})

test('a forked copy (readOnly) shows the proposal with no Schedule or Dismiss button and says why', async ({ browser }) => {
  const { ctx, page, card, s } = await open(browser, { block: PROPOSAL({ readOnly: true }) })
  await expect(card).toContainText('Summarise last week sales by region')
  await expect(card).toContainText('comes from a shared chat')
  await expect(card.getByRole('button')).toHaveCount(0)
  expect(s.accepts).toHaveLength(0)
  await shot(page, 'card-readonly')
  await ctx.close()
})

test('Dismiss hides the card and writes nothing', async ({ browser }) => {
  const { ctx, page, card, s } = await open(browser)
  await card.getByRole('button', { name: 'Not now', exact: true }).click()
  await expect(page.getByTestId('schedule-proposal')).toHaveCount(0)
  await page.waitForTimeout(200)
  expect(s.accepts).toHaveLength(0)
  expect(s.writes).toBe(0)
  await ctx.close()
})

test('the card has no accessibility violations, in dark and light', async ({ browser }) => {
  for (const theme of ['dark', 'light']) {
    const { ctx, page, card } = await open(browser, { theme })
    await page.waitForTimeout(700) // the message's fade-in
    const r = await new AxeBuilder({ page }).include('[data-testid="schedule-proposal"]').withTags(AXE_TAGS).analyze()
    expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), theme).toEqual([])
    await expect(card).toBeVisible()
    await ctx.close()
  }
})
