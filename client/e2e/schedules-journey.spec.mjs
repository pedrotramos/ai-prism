// The automated CEO journey (sched-g-journey-e2e; design-schedules-jobs.md §15.0, §15.5, §15.9 T-journey part 1, §15.19.6), in pt-BR, light and dark:
//
//   1. chat: a question (answered with web search), then "repita a cada hora" -> the proposal card (the §15.5 copy) -> [Agendar] -> ONE popup -> "Agendado"
//   2. the browser context closes: no session, no cookie, no tab
//   3. the clock advances 2 h: TWO runs fire in the server's process with no request from a browser (asserted at the server: two `schedule_runs` succeeded, two slots
//      >= 60 min apart, every gateway call of a run carried a token minted from the offline grant and never the user's session token or any ambient one)
//   4. a NEW context shows the 2 run chats, with their answers, under "Meus agendamentos"
//   5. "Desativar" -> the row leaves the active list; one more hour: still 2 runs
//   6. day 335 of a new authorization -> the renew banner -> [Renovar] -> popup -> the banner is gone
//
// NO workspace page, no notebook, at most one self-closing window per authorization: every navigation of every tab stays on the app's origin; the platform stub's
// origin is only ever opened by the popup. Not a fixture-server spec: it boots the REAL server (client/e2e/journey-stack.mjs) on a local Postgres, with a stub of the
// platform (OIDC, SCIM, the AI Gateway) and the schedule engine on a fake clock. No Databricks, no network.
//
//   JOURNEY_PGPORT=<a local Postgres with pgvector, user/password ai_prism> [JOURNEY_PGHOST=127.0.0.1] CI=1 npx playwright test client/e2e/schedules-journey.spec.mjs
//   SCHED_G_JOURNEY_SHOTS=<dir>   writes one screenshot per step
import { test, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { AXE_TAGS } from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SHOTS = process.env.SCHED_G_JOURNEY_SHOTS || ''
const PGPORT = process.env.JOURNEY_PGPORT || ''
const HOUR = 3_600_000
const DAY = 24 * HOUR
const OWNER = 'ceo@example.com'
const QUESTION = 'Qual o preço do bitcoin agora? Devo comprar ou vender?'
const SESSION_TOKEN = 'user-session-token'
// §15.5: "Próxima execução: hoje às 15:00 (horário de Brasília)"
// what the fake gateway answers after the web search tool returned: the foreground question and each scheduled run
const ANSWER = /The tool returned:/
const ASSISTANT_SAYS = 'Posso repetir esta pergunta a cada hora e guardar cada resposta para você, mesmo com o AI Prism fechado.'
const NEXT_RUN_LABEL = 'Próxima execução'
const NEXT_RUN = /(hoje|amanhã) às \d{2}:\d{2} \(horário de Brasília\)/
// What the CEO says for step 3 (§15.0): the literal words of the acceptance journey
const ASK_TO_REPEAT = 'repita a cada hora'

test.skip(!PGPORT, 'JOURNEY_PGPORT (a local Postgres with pgvector) is not set')
// the stack runs the server's TypeScript directly (type stripping): the repo's own engines floor
const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split('.').map(Number)
test.skip(nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 18), `Node ${process.versions.node} is below the repo's >=22.18 (the journey stack runs server/*.ts directly)`)

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

async function startStack() {
  const [app, ctl, stub] = [await freePort(), await freePort(), await freePort()]
  // an allowlist, not the developer's shell: a proxy, a Databricks profile or a stray token in the environment must not change what the journey does
  const shellEnv = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'SHELL', 'TERM'].filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]))
  const env = { ...shellEnv, NO_PROXY: '127.0.0.1,localhost', JOURNEY_PORT: String(app), JOURNEY_CTL_PORT: String(ctl), JOURNEY_STUB_PORT: String(stub), JOURNEY_OWNER: OWNER, PGPORT, PGHOST: process.env.JOURNEY_PGHOST || '127.0.0.1' }
  const child = spawn(process.execPath, [path.join(HERE, 'journey-stack.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  child.stderr.on('data', (d) => (out += d))
  if (process.env.JOURNEY_LOG) for (const st of [child.stdout, child.stderr]) st.on('data', (d) => appendFileSync(process.env.JOURNEY_LOG, d))
  const exited = new Promise((r) => child.once('exit', r))
  const tail = () => out.slice(-4000)
  const deadline = Date.now() + 90_000
  while (!/journey stack ready/.test(out)) {
    if (child.exitCode !== null) throw new Error(`the journey stack exited early:\n${out.slice(-1500)}`)
    if (Date.now() > deadline) throw new Error(`the journey stack did not start:\n${out.slice(-1500)}`)
    await new Promise((r) => setTimeout(r, 200))
  }
  const base = `http://127.0.0.1:${ctl}`
  return {
    app: `http://127.0.0.1:${app}`,
    stubOrigin: `http://127.0.0.1:${stub}`,
    tail,
    state: async () => (await fetch(`${base}/state`)).json(),
    advance: async (ms, o = {}) => (await fetch(`${base}/advance`, { method: 'POST', body: JSON.stringify({ ms, ...o }) })).json(),
    async stop() {
      child.kill('SIGTERM')
      await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))])
      if (child.exitCode === null) child.kill('SIGKILL')
    },
  }
}

/** What the Apps proxy adds. The context also records every navigation and every request, to prove the journey never leaves the app (and the platform stub only in the popup). */
async function newCtx(browser, stack, theme, log) {
  const ctx = await browser.newContext({
    baseURL: stack.app,
    viewport: { width: 1280, height: 860 },
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    colorScheme: theme,
    extraHTTPHeaders: { 'x-forwarded-email': OWNER, 'x-forwarded-access-token': SESSION_TOKEN },
  })
  await ctx.addInitScript(([th]) => {
    try {
      localStorage.setItem('prism-theme', th)
      localStorage.setItem('prism-ui-lang', 'pt')
    } catch {}
  }, [theme])
  ctx.on('page', (p) => {
    log.pages.push(p)
    p.on('framenavigated', (f) => {
      if (f === p.mainFrame()) log.navs.push({ page: p, url: f.url() })
    })
  })
  ctx.on('request', (r) => {
    try {
      log.requests.push({ url: r.url(), page: r.frame()?.page() ?? null })
    } catch {}
  })
  return ctx
}

const originOf = (u) => {
  try {
    return new URL(u).origin
  } catch {
    return u
  }
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.waitForTimeout(500)
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) })
}
/** axe on the schedule surface itself (the card, the page, the banner), once its fade-in has finished (a mid-animation opacity reads as low contrast). */
async function axeClean(page, where, selector) {
  await page.waitForTimeout(800)
  const r = await new AxeBuilder({ page }).include(selector).withTags(AXE_TAGS).analyze()
  expect(r.violations.map((v) => `${where}: ${v.id} (${v.impact}) ${v.nodes.map((n) => n.target.join(' ')).join(' | ').slice(0, 200)}`)).toEqual([])
}
/** The first-visit tour (a modal layer) is the product's own onboarding, not the journey: Esc skips it for good (it is remembered per user, server-side). */
async function skipTour(page) {
  const tour = page.getByTestId('tour-root')
  if (await tour.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
    await page.keyboard.press('Escape')
    await expect(tour).toHaveCount(0)
  }
}
async function send(page, text) {
  const box = page.locator('textarea').first()
  const btn = page.getByRole('button', { name: 'Enviar', exact: true })
  await expect(async () => {
    await box.fill(text)
    await expect(btn).toBeEnabled({ timeout: 1000 })
    await btn.click({ timeout: 1000 })
  }).toPass({ timeout: 30_000 })
}

for (const theme of ['light', 'dark']) {
  test.describe(`the CEO journey, offline grant, ${theme}`, () => {
    test.describe.configure({ mode: 'serial', timeout: 300_000 })
    let stack
    const log = { pages: [], navs: [], requests: [] }
    let appRequestsBefore = 0
    const popupsOpened = []

    test.beforeAll(async () => {
      stack = await startStack()
    })
    test.afterAll(async () => {
      await stack?.stop()
    })

    test.afterEach(async ({}, testInfo) => {
      if (testInfo.status !== testInfo.expectedStatus && stack) await testInfo.attach('journey-stack.log', { body: stack.tail(), contentType: 'text/plain' })
    })

    const shots = (n) => `${theme}-${n}`

    test('1. a question, "repita a cada hora", the card, [Agendar], one popup, "Agendado"', async ({ browser }) => {
      const ctx = await newCtx(browser, stack, theme, log)
      const page = await ctx.newPage()
      page.on('popup', (p) => popupsOpened.push(p))
      await page.goto('/')
      await skipTour(page)
      await send(page, QUESTION)
      // the answer (the fake gateway's, after a real call of the managed web search) is in the chat
      await expect(page.getByText(ANSWER).first()).toBeVisible({ timeout: 60_000 })
      await shot(page, shots('01-question-answered'))
      await send(page, ASK_TO_REPEAT)
      const card = page.getByTestId('schedule-proposal')
      await expect(card).toBeVisible({ timeout: 60_000 })
      // §15.5: what the assistant says next to the card (the model's words, scripted in the stack), in the same answer
      await expect(page.getByText(ASSISTANT_SAYS, { exact: true })).toBeVisible()
      // §15.5: the card, word by word (the next-run line is "<hoje|amanhã> às HH:MM (horário de Brasília)": the day depends on when the test runs)
      await expect(card.getByText('Agendamento', { exact: true })).toBeVisible()
      await expect(card.getByText('Pergunta:', { exact: true })).toBeVisible()
      await expect(card.getByText(QUESTION, { exact: true }).first()).toBeVisible()
      await expect(card.getByText('Frequência:', { exact: true })).toBeVisible()
      await expect(card.getByText('A cada hora', { exact: true })).toBeVisible()
      await expect(card).toContainText(NEXT_RUN_LABEL)
      await expect(card.getByText(NEXT_RUN, { exact: false }).first()).toBeVisible()
      await expect(card.getByTestId('schedule-proposal-notice')).toHaveText('Usa busca na web. Cada execução consome IA no seu nome.') // the notice line, one sentence per fact
      // §15.5, character for character: the product name is the app's own ("AI Prism": message.aiName, branding is off in this stack)
      await expect(card.getByTestId('schedule-grant-consent')).toHaveText(
        'Ao agendar, você autoriza o AI Prism a executar seus agendamentos com as suas permissões, mesmo quando você não estiver online. Você pode desativar quando quiser em Meus agendamentos.'
      )
      await expect(card.getByRole('button', { name: 'Agendar', exact: true })).toBeVisible()
      await expect(card.getByRole('button', { name: 'Agora não', exact: true })).toBeVisible()
      await shot(page, shots('02-proposal-card'))
      await axeClean(page, 'the proposal card', '[data-testid="schedule-proposal"]')

      const before = await stack.state()
      expect(before.grants).toEqual([])
      const popup = page.waitForEvent('popup')
      await card.getByRole('button', { name: 'Agendar', exact: true }).click()
      const win = await popup
      // the stub sign-in redirects straight back: the window ends on the app's callback and closes itself
      await expect.poll(() => win.isClosed(), { timeout: 30_000 }).toBe(true)
      await expect(card.getByRole('status')).toHaveText(/^Agendado\. Próxima execução (hoje|amanhã) às \d{2}:\d{2}\. As respostas ficam em Meus agendamentos\.$/, { timeout: 30_000 })
      await expect(card.getByRole('button', { name: 'Ver agendamentos' })).toBeVisible()
      await shot(page, shots('03-agendado'))

      expect(popupsOpened).toHaveLength(1) // at most ONE window
      const s = await stack.state()
      expect(s.grants.map((g) => [g.owner_email, g.state])).toEqual([[OWNER, 'active']])
      expect(s.schedules).toHaveLength(1)
      expect(s.schedules[0].status).toBe('active')
      expect(s.authorizes).toHaveLength(1)
      // the offline scopes, never the forbidden ones (§15.4)
      const scopes = String(s.authorizes[0].scope).split(/\s+/)
      expect(scopes).toContain('offline_access')
      expect(scopes.join(' ')).not.toMatch(/all-apis|\bjobs|\bworkspace|sandbox|\bfiles/)
      expect(s.authorizes[0].method).toBe('S256')
      expect(s.tokens.map((t) => t.grant).filter((g) => g !== 'client_credentials')).toEqual(['authorization_code']) // the user's grant (the app SP's own client_credentials is not one)
      await ctx.close() // step 2: no session, no cookie, no open tab
    })

    // the card announces web search, so the schedule must keep it (acceptScheduleProposal records the proposal's tools)
    test('1b. the schedule keeps the web search the card announced (the schedule records its tools)', async () => {
      const s = await stack.state()
      expect(s.schedules[0].tools).toContain('web-search')
    })

    test('2-3. the browser is closed; two hours later two runs have fired in the server, with no request from a browser', async () => {
      const before = await stack.state()
      expect(before.runs.filter((r) => r.status === 'succeeded')).toHaveLength(0)
      appRequestsBefore = before.appRequests
      const gwBefore = before.gwCalls.length
      const after = await stack.advance(2 * HOUR)
      // nobody asked the app for anything while the clock moved and the runs fired
      expect(after.appRequests).toBe(appRequestsBefore)
      const ok = after.runs.filter((r) => r.status === 'succeeded')
      expect(ok, JSON.stringify(after.runs)).toHaveLength(2)
      const slots = ok.map((r) => Date.parse(r.slot_at)).sort((a, b) => a - b)
      expect(slots[1] - slots[0]).toBeGreaterThanOrEqual(HOUR)
      expect(new Set(ok.map((r) => r.session_id)).size).toBe(2) // one chat per run
      // every mint used the offline grant: a refresh token, one per run, never the SP and never the user's session token
      const refreshes = after.tokens.filter((t) => t.grant === 'refresh_token')
      expect(refreshes.length).toBeGreaterThanOrEqual(2)
      const minted = new Set(after.mintedAccessTokens)
      const during = after.gwCalls.slice(gwBefore)
      const turnCalls = during.filter((c) => /chat\/completions/.test(c.path))
      expect(turnCalls.length).toBeGreaterThanOrEqual(2)
      for (const c of during) {
        expect(c.auth, `${c.method} ${c.path}`).toMatch(/^Bearer offline-at-/)
        expect(minted.has(String(c.auth).replace(/^Bearer /, '')), `${c.path} used a token that was not minted from the grant`).toBe(true)
      }
      // one web search PER RUN, through the managed MCP with that run's own minted token: every fired timer is one step that started exactly one run, and the calls
      // made while it ran are attributed to it (the runs of one step cannot overlap another step's: the stack settles before it moves on)
      const mine = after.steps.filter((st) => st.runIds.length > 0)
      expect(mine.map((st) => st.runIds.length), JSON.stringify(after.steps)).toEqual([1, 1])
      const perRun = mine.map((st) => after.gwCalls.slice(st.gwFrom, st.gwTo))
      for (const calls of perRun) {
        const searches = calls.filter((c) => /system\.ai\.web_search$/.test(c.path) && c.rpc === 'tools/call')
        expect(searches, JSON.stringify(calls.map((c) => [c.path, c.rpc, c.tool]))).toHaveLength(1)
        expect(calls.filter((c) => /chat\/completions/.test(c.path)).length).toBeGreaterThanOrEqual(1)
        expect(new Set(calls.map((c) => c.auth)).size, 'one dispatch = one mint: a run uses one token').toBe(1)
      }
      expect(new Set(perRun.map((calls) => calls[0].auth)).size, 'each run has its own mint').toBe(2)
      expect(perRun.flat()).toHaveLength(during.length) // no gateway call outside a run
      expect(after.spTokens.length, 'the app SP is real in this stack (its token backs the database pool and the key store)').toBeGreaterThan(0)
      for (const sp of after.spTokens) expect(JSON.stringify(during.map((c) => c.auth)), 'a scheduled turn never carries the app SP token (D61)').not.toContain(sp)
      expect(JSON.stringify(during.map((c) => c.auth))).not.toContain(SESSION_TOKEN)
      expect(JSON.stringify(during.map((c) => c.auth))).not.toContain('local-dev-token')
      // the grant rotated its refresh token each time (single use) and is still active
      expect(after.grants.map((g) => g.state)).toEqual(['active'])
    })

    test('4. a new context: the two run chats, with their answers, under "Meus agendamentos"', async ({ browser }) => {
      const ctx = await newCtx(browser, stack, theme, log)
      const page = await ctx.newPage()
      await page.goto('/#/schedules')
      await expect(page.getByTestId('schedules-page')).toBeVisible()
      const row = page.getByTestId('schedule-row')
      await expect(row).toHaveCount(1)
      await expect(row).toContainText('Preço do bitcoin')
      await expect(row.getByTestId('schedule-state')).toHaveText('Ativo')
      await expect(row.getByTestId('schedule-last-status')).toContainText('Última execução: Concluída')
      await row.getByRole('button', { name: 'Histórico' }).click()
      const items = row.getByTestId('run-item')
      await expect(items).toHaveCount(2)
      await shot(page, shots('04-two-runs'))
      await axeClean(page, 'my schedules', '[data-testid="schedules-page"]')
      for (let i = 0; i < 2; i++) {
        await row.getByTestId('run-item').nth(i).getByRole('button', { name: 'Abrir conversa' }).click()
        await expect(page.getByText(QUESTION).first()).toBeVisible({ timeout: 30_000 })
        await expect(page.getByText(ANSWER).first()).toBeVisible({ timeout: 30_000 })
        if (i === 0) await shot(page, shots('05-run-chat'))
        await page.goto('/#/schedules')
        await row.getByRole('button', { name: 'Histórico' }).click()
      }
      await ctx.close()
    })

    test('5. "Desativar": the row leaves the active list and the next slot does not fire', async ({ browser }) => {
      const ctx = await newCtx(browser, stack, theme, log)
      const page = await ctx.newPage()
      await page.goto('/#/schedules')
      await page.getByRole('button', { name: 'Desativar agendamentos' }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText('Desativar agendamentos?')
      await expect(dialog).toContainText('Nenhuma tarefa será executada e a autorização será apagada.')
      await shot(page, shots('06-desativar-dialog'))
      await dialog.getByRole('button', { name: 'Desativar', exact: true }).click()
      const row = page.getByTestId('schedule-row')
      await expect(row.getByTestId('schedule-state')).toHaveText('Pausado')
      await expect(row).toContainText('Aguardando a sua autorização. Autorize para voltar a rodar.')
      await expect(page.getByTestId('grant-banner')).toHaveText(/Agendamentos desativados\. Suas tarefas começam de novo quando você autorizar\./)
      await shot(page, shots('07-desativado'))
      const s = await stack.state()
      expect(s.grants).toEqual([]) // the authorization is erased
      expect(s.schedules.map((x) => x.status)).toEqual(['paused_system'])
      const after = await stack.advance(HOUR)
      expect(after.runs.filter((r) => r.status === 'succeeded')).toHaveLength(2) // still 2
      expect(after.runs).toHaveLength(2)
      await ctx.close()
    })

    test('6. day 335: the renew banner, [Renovar], the popup, and the banner is gone', async ({ browser }) => {
      // the user authorizes again from the paused row (one window), then the clock is at day 335 of THAT authorization
      let ctx = await newCtx(browser, stack, theme, log)
      let page = await ctx.newPage()
      page.on('popup', (p) => popupsOpened.push(p))
      await page.goto('/#/schedules')
      const popup = page.waitForEvent('popup')
      await page.getByTestId('schedule-row').getByRole('button', { name: 'Autorizar' }).click()
      const win = await popup
      await expect.poll(() => win.isClosed(), { timeout: 30_000 }).toBe(true)
      await expect(page.getByTestId('schedule-state')).toHaveText('Ativo', { timeout: 30_000 })
      await expect(page.getByTestId('grant-banner')).toHaveCount(0)
      await ctx.close()

      const jumped = await stack.advance(335 * DAY + HOUR, { fire: false }) // the clock only: a year of hourly timers is not the point of this step
      expect(jumped.grants.map((g) => g.state)).toEqual(['active'])

      ctx = await newCtx(browser, stack, theme, log)
      await ctx.clock.setFixedTime(new Date(jumped.now)) // the page measures the 30 days from ITS clock
      page = await ctx.newPage()
      page.on('popup', (p) => popupsOpened.push(p))
      await page.goto('/#/schedules')
      const banner = page.getByTestId('grant-banner')
      await expect(banner).toBeVisible()
      await expect(banner).toContainText(/^Sua autorização para agendamentos vence em 30 dias \(.+\)\. Seus agendamentos continuam até lá\./)
      await shot(page, shots('08-renew-banner'))
      await axeClean(page, 'the renew banner', '[data-testid="schedules-page"]')
      const renew = page.waitForEvent('popup')
      await banner.getByRole('button', { name: 'Renovar agora' }).click()
      const win2 = await renew
      await expect.poll(() => win2.isClosed(), { timeout: 30_000 }).toBe(true)
      await expect(page.getByTestId('grant-banner')).toHaveCount(0, { timeout: 30_000 })
      await expect(page.getByTestId('grant-renewed')).toBeVisible()
      await shot(page, shots('09-renewed'))
      const s = await stack.state()
      expect(s.grants.map((g) => g.state)).toEqual(['active'])
      expect(Date.parse(s.grants[0].session_expires_at) - s.now).toBeGreaterThanOrEqual(364 * DAY)
      await ctx.close()
    })

    test('no workspace page, no notebook, at most one self-closing window per authorization', async () => {
      // 3 authorizations in the whole journey (first schedule, authorize again, renew): exactly 3 windows
      expect(popupsOpened).toHaveLength(3)
      const app = originOf(stack.app)
      for (const n of log.navs) {
        if (popupsOpened.includes(n.page)) continue // the popup is the only page that may pass through the platform's sign-in
        expect(originOf(n.url), `a tab left the app: ${n.url}`).toBe(app)
      }
      for (const r of log.requests) {
        const o = originOf(r.url)
        if (o === app || r.url.startsWith('data:') || r.url.startsWith('blob:')) continue
        expect(o, `${r.url} was requested outside the app`).toBe(originOf(stack.stubOrigin))
        expect(popupsOpened.includes(r.page), `only the popup may reach the platform: ${r.url}`).toBe(true)
      }
      expect(log.pages.length - popupsOpened.length).toBeGreaterThan(0)
    })
  })
}
