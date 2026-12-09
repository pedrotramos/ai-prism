// agents-t7: the Agent Studio (#/agents/studio/:id). The /api/studio-agents routes are answered by a small in-test backend (page.route) that keeps the
// agent's draft, revision and versions, runs the REAL validateGraph from shared/ and streams a run through a controllable stream, so every step the
// UI shows is one this test pushed. The unit logic is client/src/components/agentStudio/studioLogic.test.ts.
//
// AC1 "Create agent" names the agent and opens its Studio; "Edit in Studio" in the Agents drawer opens an existing one
// AC2 build a graph with the keyboard only (palette, inspector, connections); validation errors show ON the node that has them
// AC3 Save, then Publish gives v1; another save and publish gives v2; Versions lists both and can load one as the draft
// AC4 a 409 on save shows "Reload and reapply", which keeps this editor's changes on top of the other person's draft
// AC5 Run: live steps with working and waiting times, the approval prompt (focus moves to it; Approve and Reject post), the output and the end
// AC6 the tour starts on a first visit, can be skipped (and stays skipped), and re-run from the Tour button
// AC7 axe clean in light and dark (and on a phone); the palette and inspector are reached with Tab
// Screenshots go to AGENT_STUDIO_SHOTS when set.
import { test, expect } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { AXE_TAGS, newVariantContext } from './lib.mjs'
import { NODE_CATALOG, validateGraph } from '../../shared/agentGraph.ts'

const SHOTS = process.env.AGENT_STUDIO_SHOTS
const ID = 12
const TOURKEY = 'aiPrism.agentStudioTour.v1'
const CATALOG = {
  version: NODE_CATALOG.version,
  categories: NODE_CATALOG.categories,
  pickers: { tools: ['python', 'genie-one', 'image-gen', 'web-search', 'genie', 'vector-search', 'uc', 'mcp-external', 'memory', 'agents'].map((key) => ({ key, disabled: key === 'python' })) },
  settings: {},
  nodes: NODE_CATALOG.nodes,
}
const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const card = { key: `studio:${ID}`, source: 'studio', subtype: 'studio', name: 'Weekly report', description: 'Summarises the week', access: 'owner', state: 'ready', streaming: false, runsAs: 'invoker', toolName: 'agent_s_weekly', updatedAt: '2026-12-01T00:00:00.000Z' }

/** A graph that is complete: trigger, one model call, one reply. */
const GOOD = {
  nodes: [
    { id: 'trigger_manual_1', type: 'trigger_manual', config: {}, position: { x: 40, y: 80 } },
    { id: 'llm_1', type: 'llm', config: { prompt: 'Summarise {{input}}' }, position: { x: 340, y: 80 } },
    { id: 'output_reply_1', type: 'output_reply', config: { template: '{{llm_1.output}}' }, position: { x: 640, y: 80 } },
  ],
  edges: [
    { id: 'trigger_manual_1->llm_1', source: 'trigger_manual_1', target: 'llm_1' },
    { id: 'llm_1->output_reply_1', source: 'llm_1', target: 'output_reply_1' },
  ],
}

/** The in-test backend. `state` is what the tests read and tweak. */
async function backend(page, init = {}) {
  const st = { revision: 1, graph: { nodes: [], edges: [] }, name: 'Weekly report', description: '', versions: [], published: null, conflictNext: false, calls: [], approvals: [], created: [], ...init }
  const trig = (g) => (g.nodes.some((n) => n.type === 'trigger_chat') ? 'chat' : 'manual')
  await page.route('**/api/agents/status', (r) => json(r, 200, { enabled: false, reason: 'env_off' }))
  await page.route('**/api/agent-catalog**', (r) => json(r, 200, { agents: [card], sources: [{ source: 'studio', ok: true }] }))
  await page.route('**/api/studio-agent-runs/*/approval', (r) => {
    st.approvals.push(r.request().postDataJSON())
    return json(r, 200, { ok: true })
  })
  await page.route('**/api/studio-agent-runs/*/cancel', (r) => json(r, 200, { ok: true }))
  await page.route(/\/api\/studio-agents(\/.*)?$/, async (r) => {
    const req = r.request()
    const path = new URL(req.url()).pathname.replace('/api/studio-agents', '')
    const m = req.method()
    st.calls.push(`${m} ${path || '/'}`)
    if (path === '/node-catalog') return json(r, 200, CATALOG)
    if (path === '/validate') {
      const g = req.postDataJSON().graph
      return json(r, 200, validateGraph(g, { trigger: trig(g) }))
    }
    if (path === '' && m === 'POST') {
      st.created.push(req.postDataJSON())
      return json(r, 201, { id: ID })
    }
    if (path === `/${ID}` && m === 'GET') return json(r, 200, { agent: { ...card, name: st.name, description: st.description }, access: 'owner', draftGraph: st.graph, revision: st.revision, publishedVersion: st.published })
    if (path === `/${ID}` && m === 'PATCH') {
      const b = req.postDataJSON()
      if (b.revision !== st.revision) return json(r, 409, { error: 'conflict', code: 'conflict' })
      st.revision += 1
      if (b.name) st.name = b.name
      if (b.description !== undefined) st.description = b.description
      return json(r, 200, { id: ID, name: st.name, description: st.description, revision: st.revision, publishedVersion: st.published })
    }
    if (path === `/${ID}/graph` && m === 'PUT') {
      const b = req.postDataJSON()
      if (st.conflictNext || b.baseVersion !== st.revision) {
        st.conflictNext = false
        return json(r, 409, { error: 'version_conflict', code: 'version_conflict' })
      }
      st.revision += 1
      st.graph = b.graph
      return json(r, 200, { version: st.revision, hash: 'h' + st.revision })
    }
    if (path === `/${ID}/versions` && m === 'GET') return json(r, 200, { versions: st.versions.map(({ graph: _g, ...v }) => v), publishedVersion: st.published })
    const vm = path.match(new RegExp(`^/${ID}/versions/(\\d+)$`))
    if (vm && m === 'GET') {
      const v = st.versions.find((x) => x.version === Number(vm[1]))
      return v ? json(r, 200, v) : json(r, 404, { error: 'not_found', code: 'not_found' })
    }
    if (path === `/${ID}/publish` && m === 'POST') {
      const b = req.postDataJSON()
      if (b.version !== st.revision) return json(r, 409, { error: 'version_conflict', code: 'version_conflict' })
      const n = st.versions.length + 1
      st.versions.push({ version: n, graph: st.graph, graphHash: `abcdef${n}0123456789`, createdBy: 'me@example.com', createdAt: new Date(2026, 11, n).toISOString() })
      st.published = n
      return json(r, 200, { publishedVersion: n, hash: 'h' })
    }
    return json(r, 404, { error: 'not_found', code: 'not_found' })
  })
  // the run is a stream the test feeds, like the chat SSE of lib.mjs
  await page.addInitScript((id) => {
    const orig = window.fetch.bind(window)
    window.__runBodies = []
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      if (new RegExp(`/api/studio-agents/${id}/run$`).test(url)) {
        window.__runBodies.push(JSON.parse(init.body))
        let ctrl
        const enc = new TextEncoder()
        const body = new ReadableStream({ start(c) { ctrl = c } })
        window.__run = { push: (o) => ctrl.enqueue(enc.encode('data: ' + JSON.stringify(o) + '\n\n')), end: () => ctrl.close() }
        return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
      }
      return orig(input, init)
    }
  }, ID)
  return st
}

async function open(browser, variant, init = {}, { tour = 'skipped', hash = `#/agents/studio/${ID}` } = {}) {
  const ctx = await newVariantContext(browser, variant)
  if (tour) await ctx.addInitScript(([k, v]) => localStorage.setItem(k, v), [TOURKEY, tour])
  const page = await ctx.newPage()
  const st = await backend(page, init)
  await page.goto('/' + hash)
  return { ctx, page, st }
}
const LIGHT = { theme: 'light', mobile: false }
const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))))
const axe = async (page) => {
  await settled(page)
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze()
  expect(r.violations, JSON.stringify(r.violations.map((v) => ({ id: v.id, n: v.nodes.map((x) => x.target.join(' ')) })))).toEqual([])
}
const shot = async (page, name) => {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await settled(page)
  await page.screenshot({ path: `${SHOTS}/${name}.png` })
}
const add = (page, name) => page.getByRole('navigation', { name: 'Nodes' }).getByRole('button', { name: new RegExp(`^${name}`) })
const node = (page, id) => page.locator(`[data-node-id="${id}"]`)
const field = (page, name) => page.getByLabel(name, { exact: false }).first()
const runStream = (page, ev) => page.evaluate((e) => window.__run.push(e), ev)

test('AC1: "Create agent" names the agent and opens its Studio; "Edit in Studio" opens an existing agent', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, LIGHT, { graph: GOOD }, { hash: '#/agents' })
  await page.getByRole('button', { name: 'Create agent' }).click()
  await expect(page).toHaveURL(/#\/agents\/new$/)
  await page.getByLabel('Name', { exact: true }).fill('Weekly report')
  await page.getByRole('button', { name: 'Create and open the Studio' }).click()
  await expect(page).toHaveURL(new RegExp(`#/agents/studio/${ID}$`))
  expect(st.created).toEqual([{ name: 'Weekly report' }])
  await expect(page.getByLabel('Agent name')).toHaveValue('Weekly report')
  await expect(node(page, 'llm_1')).toBeVisible()
  // back to the tab, then the drawer's edit action
  await page.getByRole('button', { name: 'Back to agents' }).click()
  await page.getByRole('button', { name: /Weekly report/ }).first().click()
  await page.getByRole('button', { name: 'Edit in Studio' }).click()
  await expect(page).toHaveURL(new RegExp(`#/agents/studio/${ID}$`))
  await ctx.close()
})

test('AC2: build a graph with the keyboard; the errors show on the node that has them', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT)
  await expect(page.locator('[data-empty-canvas]')).toBeVisible()
  // the palette is a list of buttons: Tab reaches them and Enter adds
  const trigger = add(page, 'Manual trigger')
  await trigger.focus()
  await page.keyboard.press('Enter')
  await expect(node(page, 'trigger_manual_1')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Manual trigger' })).toBeVisible()
  await expect(add(page, 'Chat trigger')).toBeDisabled() // a graph has one trigger
  await add(page, 'Model call').focus()
  await page.keyboard.press('Enter')
  // the new node's first field has the focus; its required prompt is empty, so the node is red, with the reason in words
  await expect(field(page, 'Prompt')).toBeFocused()
  await expect(node(page, 'llm_1')).toHaveAttribute('data-has-error', 'true')
  await expect(node(page, 'llm_1').locator('[data-node-errors]')).toContainText('Fill in the required fields correctly.')
  await expect(page.locator('[data-inspector-errors]')).toContainText('Fill in the required fields correctly.')
  await field(page, 'Prompt').fill('Summarise {{input}}')
  // the required field is fixed, so that message is gone; what is left is the real one: nothing connects the node yet
  await expect(node(page, 'llm_1').locator('[data-node-errors]')).not.toContainText('Fill in the required fields correctly.')
  await expect(node(page, 'llm_1').locator('[data-node-errors]')).toContainText('No path from the trigger reaches this node.')
  // wire it without the mouse: the Connections section of the inspector
  await expect(page.locator('[data-connect-select="out"] option[value="trigger_manual_1"]')).toHaveCount(0) // a trigger takes no input: it is not offered
  await add(page, 'Reply').focus()
  await page.keyboard.press('Enter')
  await field(page, 'Reply text').fill('{{llm_1.output}}')
  await node(page, 'llm_1').click()
  await expect(page.getByRole('heading', { name: 'Model call' })).toBeVisible()
  await page.locator('[data-connect-select="out"]').selectOption('output_reply_1')
  await expect(page.locator('[data-edge-row]')).toContainText('output_reply_1')
  await node(page, 'trigger_manual_1').click()
  await page.locator('[data-connect-select="out"]').selectOption('llm_1')
  // a complete graph: nothing is red any more, and the header says so
  await expect(page.locator('[data-node-errors]')).toHaveCount(0)
  await expect(page.locator('[data-save-state]')).not.toContainText('problem')
  // an incomplete one is told on the node: remove the reply and the model call has no output
  await node(page, 'output_reply_1').click()
  await page.locator('[data-remove-node]').click()
  await expect(page.locator('[data-general-errors]')).toContainText('Add an output node')
  await ctx.close()
})

test('AC3: Save, then Publish gives v1; another save and publish gives v2; an older version loads as the draft', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, LIGHT, { graph: GOOD })
  await expect(node(page, 'llm_1')).toBeVisible()
  await expect(page.locator('[data-save]')).toBeDisabled() // nothing changed yet
  await node(page, 'llm_1').click()
  await field(page, 'Prompt').fill('Summarise {{input}} in one line')
  await expect(page.locator('[data-save-state]')).toContainText('Unsaved changes')
  await page.locator('[data-save]').click()
  await expect(page.locator('[data-save-state]')).toContainText('Saved · draft 2')
  await page.getByRole('tab', { name: 'Versions' }).click()
  await page.locator('[data-publish]').click()
  await expect(page.locator('[data-version="1"]')).toContainText('published')
  expect(st.published).toBe(1)
  // a second change: Publish saves first, and the new version is v2
  await node(page, 'llm_1').click()
  await field(page, 'Prompt').fill('Summarise {{input}} in two lines')
  await page.getByRole('tab', { name: 'Versions' }).click()
  await expect(page.locator('[data-publish]')).toHaveText('Save and publish')
  await page.locator('[data-publish]').click()
  await expect(page.locator('[data-version="2"]')).toContainText('published')
  expect(st.published).toBe(2)
  expect(st.versions.map((v) => v.version)).toEqual([1, 2])
  expect(st.graph.nodes.find((n) => n.id === 'llm_1').config.prompt).toBe('Summarise {{input}} in two lines')
  await shot(page, 'versions-light')
  // v1 as the draft
  await page.getByRole('button', { name: 'Load as draft (v1)' }).click()
  await expect(page.locator('[data-save-state]')).toContainText('Unsaved changes')
  await node(page, 'llm_1').click()
  await expect(field(page, 'Prompt')).toHaveValue('Summarise {{input}} in one line')
  await ctx.close()
})

test('AC4: a 409 on save offers "Reload and reapply", which keeps my changes on top of the other draft', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, LIGHT, { graph: GOOD })
  await node(page, 'llm_1').click()
  await field(page, 'Prompt').fill('Mine')
  // meanwhile someone else saved: a new node and a new revision
  st.revision = 5
  st.graph = { ...GOOD, nodes: [...GOOD.nodes, { id: 'merge_1', type: 'merge', config: {}, position: { x: 340, y: 260 } }] }
  await page.locator('[data-save]').click()
  const banner = page.locator('[data-conflict]')
  await expect(banner).toContainText('Someone else saved this agent')
  await expect(banner.getByRole('button', { name: 'Reload and reapply' })).toBeVisible()
  await shot(page, 'conflict-light')
  await banner.getByRole('button', { name: 'Reload and reapply' }).click()
  await expect(banner).toHaveCount(0)
  await expect(node(page, 'merge_1')).toBeVisible() // theirs
  await node(page, 'llm_1').click()
  await expect(field(page, 'Prompt')).toHaveValue('Mine') // mine, on top
  await expect(page.locator('[data-save-state]')).toContainText('Unsaved changes')
  await page.locator('[data-save]').click()
  await expect(page.locator('[data-save-state]')).toContainText('Saved · draft 6')
  expect(st.graph.nodes.find((n) => n.id === 'llm_1').config.prompt).toBe('Mine')
  expect(st.graph.nodes.some((n) => n.id === 'merge_1')).toBe(true)
  await ctx.close()
})

test('AC5: a run shows live steps with their times, asks for approval, and ends with the output', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, LIGHT, { graph: GOOD, revision: 3, versions: [{ version: 1, graph: GOOD, graphHash: 'abcdef0123456789', createdBy: 'me@example.com', createdAt: '2026-12-01T00:00:00.000Z' }], published: 1 })
  await page.getByRole('tab', { name: 'Run' }).click()
  await expect(page.locator('[data-run-version]')).toHaveText('Runs version v1.')
  await expect(page.locator('[data-run-start]')).toBeDisabled() // no input yet
  await page.getByLabel('Input', { exact: true }).fill('the week')
  await page.locator('[data-run-start]').click()
  expect(await page.evaluate(() => window.__runBodies)).toEqual([{ input: 'the week', version: 1, lang: 'en' }])
  await runStream(page, { type: 'run.start', runId: 5 })
  await runStream(page, { type: 'step.start', nodeId: 'trigger_manual_1' })
  await runStream(page, { type: 'step.end', nodeId: 'trigger_manual_1', ms: 3, activeMs: 3, waitMs: 0, status: 'ok' })
  await runStream(page, { type: 'step.start', nodeId: 'llm_1' })
  // the node on the canvas and the step in the list both say it is running, right now
  await expect(node(page, 'llm_1').locator('.studio-node-step')).toContainText('Running')
  await expect(page.locator('[data-step-node="llm_1"]')).toHaveAttribute('data-step-status', 'running')
  await expect(page.locator('[data-step-node="trigger_manual_1"]')).toContainText('working 3 ms · waiting 0 ms')
  await shot(page, 'run-live-light')
  // approval: the prompt takes the focus; Approve posts the decision for that step
  await runStream(page, { type: 'awaiting_approval', stepId: 'llm_1', sends: [{ nodeId: 'llm_1', kind: 'web-search', target: null, sends: true, payload: { query: 'weekly numbers' } }], waitLeftMs: 240000 })
  const prompt = page.locator('[data-approval]')
  await expect(prompt).toBeFocused()
  await expect(prompt).toContainText('The agent wants to send this outside the workspace')
  await expect(prompt).toContainText('weekly numbers')
  await expect(node(page, 'llm_1').locator('.studio-node-step')).toContainText('Waiting for approval')
  await shot(page, 'approval-light')
  await page.locator('[data-approve]').click()
  await expect(prompt).toHaveCount(0)
  expect(st.approvals).toEqual([{ decision: 'approve', stepId: 'llm_1' }])
  await runStream(page, { type: 'step.end', nodeId: 'llm_1', ms: 4200, activeMs: 1200, waitMs: 3000, status: 'ok' })
  await runStream(page, { type: 'token', text: 'Done: all good.' })
  await runStream(page, { type: 'run.end', status: 'succeeded', output: 'Done: all good.', costUsd: 0.0123, truncated: false, timing: { wallMs: 4300, activeMs: 1300, waitMs: 3000, approvals: 1 } })
  await expect(page.locator('[data-run-result="succeeded"]')).toBeVisible()
  await expect(page.locator('[data-run-output]')).toHaveText('Done: all good.')
  await expect(page.locator('[data-step-node="llm_1"]')).toContainText('working 1.2 s · waiting 3.0 s')
  await expect(page.locator('[data-run-result]')).toContainText('Total 4.3 s · working 1.3 s · waiting 3.0 s')
  await expect(page.locator('[data-run-start]')).toBeEnabled() // over when run.end said so, with the connection still open
  await page.evaluate(() => window.__run.end())
  await ctx.close()
})

test('AC5b: a run the server ends as failed shows the code and message, and Reject posts a rejection', async ({ browser }) => {
  const { ctx, page, st } = await open(browser, LIGHT, { graph: GOOD, revision: 3, versions: [{ version: 1, graph: GOOD, graphHash: 'abcdef0123456789', createdAt: '2026-12-01T00:00:00.000Z' }], published: 1 })
  await page.getByRole('tab', { name: 'Run' }).click()
  await page.getByLabel('Input', { exact: true }).fill('x')
  await page.locator('[data-run-start]').click()
  await runStream(page, { type: 'run.start', runId: 9 })
  await runStream(page, { type: 'step.start', nodeId: 'llm_1' })
  await runStream(page, { type: 'awaiting_approval', stepId: 'llm_1', sends: [], waitLeftMs: 1000 })
  await page.locator('[data-reject]').click()
  expect(st.approvals).toEqual([{ decision: 'reject', stepId: 'llm_1' }])
  await runStream(page, { type: 'step.end', nodeId: 'llm_1', ms: 10, activeMs: 10, waitMs: 0, status: 'rejected' })
  await runStream(page, { type: 'run.end', status: 'failed', output: '', costUsd: null, errorCode: 'rejected', message: 'The approval was rejected.', timing: { wallMs: 10, activeMs: 10, waitMs: 0, approvals: 1 } })
  await expect(page.locator('[data-run-result="failed"]')).toContainText('The approval was rejected.')
  await expect(page.locator('[data-run-result="failed"]')).toContainText('rejected')
  await expect(node(page, 'llm_1').locator('.studio-node-step')).toContainText('Rejected')
  await ctx.close()
})

test('AC6: the tour starts on a first visit, can be skipped and stays skipped, and is re-run from the Tour button', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT, { graph: GOOD }, { tour: null })
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('The palette')
  await page.keyboard.press('ArrowRight')
  await expect(dialog).toContainText('The canvas')
  await shot(page, 'tour-light')
  await dialog.getByRole('button', { name: 'Skip tour' }).click()
  await expect(dialog).toHaveCount(0)
  expect(await page.evaluate((k) => localStorage.getItem(k), TOURKEY)).toBe('skipped')
  await page.reload()
  await expect(node(page, 'llm_1')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0) // skipped stays skipped
  await page.locator('[data-studio-tour]').click()
  await expect(page.getByRole('dialog')).toContainText('The palette')
  await page.keyboard.press('Escape') // Esc leaves it, like skip
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await ctx.close()
})

test('AC6b: finishing the tour is remembered too', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT, { graph: GOOD }, { tour: null })
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  for (let i = 0; i < 4; i++) await dialog.getByRole('button', { name: 'Next' }).click()
  await dialog.getByRole('button', { name: 'Finish' }).click()
  await expect(dialog).toHaveCount(0)
  expect(await page.evaluate((k) => localStorage.getItem(k), TOURKEY)).toBe('done')
  await ctx.close()
})

test('AC7: the inspector is reached with Tab from the palette and a field takes keyboard input', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT, { graph: GOOD })
  await node(page, 'llm_1').click()
  await add(page, 'Manual trigger').focus()
  // Tab never gets stuck in the palette: the canvas, then the panel's tabs, then the inspector's controls are all reachable
  const seen = new Set()
  for (let i = 0; i < 80 && !(seen.has('prompt') && seen.has('tab')); i++) {
    await page.keyboard.press('Tab')
    const what = await page.evaluate(() => {
      const el = document.activeElement
      return el?.getAttribute('role') === 'tab' ? 'tab' : el?.tagName === 'TEXTAREA' && /Prompt/.test(el.labels?.[0]?.textContent ?? '') ? 'prompt' : ''
    })
    if (what) seen.add(what)
  }
  expect([...seen].sort()).toEqual(['prompt', 'tab'])
  await field(page, 'Prompt').evaluate((el) => el.setSelectionRange(el.value.length, el.value.length))
  await page.keyboard.type(' typed')
  await expect(field(page, 'Prompt')).toHaveValue('Summarise {{input}} typed')
  // roving tabs: the arrow keys move between Node, Run and Versions
  await page.getByRole('tab', { name: 'Node' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Run' })).toBeFocused()
  await expect(page.getByRole('tab', { name: 'Run' })).toHaveAttribute('aria-selected', 'true')
  await ctx.close()
})

for (const variant of [
  { theme: 'light', mobile: false },
  { theme: 'dark', mobile: false },
  { theme: 'light', mobile: true },
]) {
  const tag = `${variant.theme}-${variant.mobile ? 'mobile' : 'desktop'}`
  test(`AC7: axe is clean and the screens look right (${tag})`, async ({ browser }) => {
    const broken = { nodes: [...GOOD.nodes, { id: 'merge_1', type: 'merge', config: {}, position: { x: 340, y: 260 } }], edges: GOOD.edges }
    const { ctx, page } = await open(browser, variant, { graph: broken, revision: 3, versions: [{ version: 1, graph: GOOD, graphHash: 'abcdef0123456789', createdBy: 'me@example.com', createdAt: '2026-12-01T00:00:00.000Z' }], published: 1 })
    await expect(node(page, 'merge_1')).toHaveAttribute('data-has-error', 'true')
    await expect(page.locator('[data-save-state]')).toContainText('problem')
    await node(page, 'merge_1').click()
    await expect(page.locator('[data-inspector-errors]')).toBeVisible()
    await axe(page)
    await shot(page, `editor-${tag}`)
    await page.getByRole('tab', { name: 'Run' }).click()
    await axe(page)
    await page.getByRole('tab', { name: 'Versions' }).click()
    await axe(page)
    await ctx.close()
  })
}

test('AC7: the empty Studio and the tour are axe clean and screenshotted (dark)', async ({ browser }) => {
  const { ctx, page } = await open(browser, { theme: 'dark', mobile: false }, {}, { tour: null })
  await expect(page.getByRole('dialog')).toBeVisible()
  await axe(page)
  await shot(page, 'tour-dark')
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-empty-canvas]')).toBeVisible()
  await axe(page)
  await shot(page, 'empty-dark')
  await ctx.close()
})

test('a missing agent says so instead of showing an empty canvas', async ({ browser }) => {
  const ctx = await newVariantContext(browser, LIGHT)
  await ctx.addInitScript(([k, v]) => localStorage.setItem(k, v), [TOURKEY, 'skipped'])
  const page = await ctx.newPage()
  await backend(page)
  await page.goto('/#/agents/studio/99')
  await expect(page.getByRole('alert')).toContainText('does not exist or you cannot edit it')
  await ctx.close()
})

test('QA RED: sidebar navigation keeps a dirty Studio open', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT, { graph: GOOD })
  await page.getByLabel('Agent name').fill('Unsaved report')
  await expect(page.locator('[data-save-state]')).toContainText('Unsaved changes')
  await page.getByRole('button', { name: 'Projects', exact: true }).click()
  await expect(page).toHaveURL(/#\/agents\/studio\/12$/)
  await ctx.close()
})

test('QA RED: saving creates an immutable version before publishing', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT, { graph: GOOD })
  await node(page, 'llm_1').click()
  await field(page, 'Prompt').fill('Saved version one {{input}}')
  await page.locator('[data-save]').click()
  await page.getByRole('tab', { name: 'Versions' }).click()
  await expect(page.locator('[data-version="1"]')).toBeVisible()
  await ctx.close()
})

test('QA RED: parameterized tool groups expose resource pickers', async ({ browser }) => {
  const { ctx, page } = await open(browser, LIGHT)
  await add(page, 'Agent with tools').focus()
  await page.keyboard.press('Enter')
  await page.getByRole('checkbox', { name: 'Genie spaces' }).check()
  await expect(page.getByRole('combobox', { name: /Genie space/ })).toBeVisible()
  await ctx.close()
})


