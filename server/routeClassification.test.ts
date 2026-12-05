// The route classification gate (ui-polish-r3 SH7, design risk 1): every route that reaches a chat or an artifact is classified, with the
// live rank it needs, in server/routeClassification.ts. A new route that is in neither the table nor the list of routes that reach
// nothing fails here, so a missed call site cannot ship by omission. No database: registering routes touches no Postgres.
//
//   node --test server/routeClassification.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'

process.env.APPKIT_BOOT = '1'
process.env.LOCAL_DEV_MODE = '1'

const { app } = await import('./index.js')
const { ROUTE_CLASSES, NOT_REACHING, classify } = await import('./routeClassification.ts')

type Layer = { route?: { path?: string; methods: Record<string, boolean> } }

function registered(): string[] {
  const out: string[] = []
  for (const layer of (app._router.stack as Layer[])) {
    if (!layer.route) continue
    for (const m of Object.keys(layer.route.methods)) out.push(`${m.toUpperCase()} ${layer.route.path}`)
  }
  return out.sort()
}

test('every registered route is classified or listed as reaching no chat and no artifact (a new route fails here until it is)', () => {
  const missing = registered().filter((line) => classify(line) === 'missing')
  assert.deepEqual(missing, [], `classify these in server/routeClassification.ts:\n${missing.join('\n')}`)
})

test('no stale row: every classified route is registered', () => {
  const have = new Set(registered())
  const stale = Object.keys(ROUTE_CLASSES).filter((line) => !have.has(line))
  assert.deepEqual(stale, [])
})

test('a route is classified once: nothing in the table also matches the "reaches nothing" list', () => {
  const both = Object.keys(ROUTE_CLASSES).filter((line) => (NOT_REACHING as RegExp[]).some((re) => re.test(line)))
  assert.deepEqual(both, [])
})

test('ranks are 0..4 and a route that needs rank 1..3 says what a caller below it gets', () => {
  for (const [line, c] of Object.entries(ROUTE_CLASSES as Record<string, { rank: number; how: string; below?: string }>)) {
    assert.ok([0, 1, 2, 3, 4].includes(c.rank), line)
    if (c.rank >= 2 && c.how !== 'share' && c.how !== 'project') assert.ok(c.below, `${line} needs a "below" code (the 403 a reader gets)`)
  }
})

test('the routes that write a chat or an artifact need at least rank 2, the ones that rewrite history rank 3', () => {
  const rank = (l: string) => (ROUTE_CLASSES as Record<string, { rank: number }>)[l]?.rank
  for (const l of ['POST /api/chat', 'POST /api/sessions/:id/continue', 'PATCH /api/decks/:id', 'POST /api/decks/:id/tweak', 'PATCH /api/spreadsheets/:id', 'POST /api/spreadsheets/:id/tweak', 'PATCH /api/documents/:id', 'POST /api/documents/:id/tweak']) assert.equal(rank(l), 2, l)
  for (const l of ['PATCH /api/sessions/:id', 'POST /api/sessions/:id/compact', 'POST /api/sessions/:id/messages/:messageId/regenerate', 'PATCH /api/messages/:id/activate', 'POST /api/sessions/:id/messages/:messageId/edit', 'POST /api/sessions/:id/messages/:messageId/question-answers']) assert.equal(rank(l), 3, l)
  for (const l of ['DELETE /api/sessions/:id', 'DELETE /api/artifacts/:kind/:id']) assert.equal(rank(l), 4, l)
})
