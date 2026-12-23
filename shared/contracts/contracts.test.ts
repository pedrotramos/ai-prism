import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseSseEvents, parseTurnEvents } from '../sse.ts'
import { TURN_EVENT_TYPES, turnEventSchema, type TurnEvent } from './turnEvents.ts'
import { userEventSchema } from './userEvents.ts'
import { errorBody } from './http.ts'
import { validateBody } from '../../server/middleware/validate.ts'
import { z } from 'zod'

// RS-2 contract tests: the recorded fake-gateway turn streams parse with 0 issues, every one of the turn event types has a schema,
// the userEvents/http contracts hold, and validateBody answers 400 without ever echoing a submitted value.

const recorded: { streams: string[] } = JSON.parse(fs.readFileSync(new URL('../../tests/fixtures/turn-events.recorded.json', import.meta.url), 'utf8'))

test('recorded fake-gateway streams parse with 0 issues', () => {
  assert.ok(recorded.streams.length >= 2)
  let n = 0
  for (const text of recorded.streams) {
    const r = parseTurnEvents(text)
    assert.deepEqual(r.issues, [])
    assert.ok(r.events.length > 0)
    n += r.events.length
    assert.equal(parseSseEvents(text).length, r.events.length)
  }
  assert.ok(n > 10)
})

// One sample per type the server emits that the recorded streams do not reach (shapes read from the emitters).
const SAMPLES: Record<string, object> = {
  token: { type: 'token', value: 'a' },
  done: { type: 'done' },
  error: { type: 'error', error: 'x', code: 'turn_busy' },
  variant: { type: 'variant', messageId: 5, variantGroup: 2 },
  notice: { type: 'notice', code: 'image_model_fallback', message: 'm' },
  meta: { type: 'meta', sessionId: '1', isNew: true, request_id: 'r' },
  deck_stream_start: { type: 'deck_stream_start', title: 't', total: 3 },
  deck_slide: { type: 'deck_slide', html: '<p/>', index: 0 },
  deck_slide_delta: { type: 'deck_slide_delta', index: 0, attempt: 0, chunk: 'c', reset: true },
  deck_slide_review: { type: 'deck_slide_review', index: 0, state: 'ok', attempt: 0 },
  deck_review_summary: { type: 'deck_review_summary', summary: {} },
  usage: { type: 'usage', usage: { prompt_tokens: 1, completion_tokens: 1 } },
  tool_call: { type: 'tool_call', id: 'c1', name: 'n', label: 'l', args: {} },
  tool_progress: { type: 'tool_progress', id: 'c1', elapsedMs: 10, steps: [] },
  tool_result: { type: 'tool_result', id: 'c1', status: 'ok', result: 'r', durationMs: 3 },
  title: { type: 'title', title: 't', sessionId: '1' },
  source: { type: 'source', toolCallId: 'c1', sources: [] },
  skill_active: { type: 'skill_active', skills: [] },
  reasoning: { type: 'reasoning', value: 'r' },
  model_route: { type: 'model_route', model: 'm', tier: 'fast', reasoning: 'low' },
  blocks: { type: 'blocks', blocks: [], content: 'c' },
  awaiting_approval: { type: 'awaiting_approval', stepId: 's', sends: [], waitLeftMs: 1 },
  tool_approval: { type: 'tool_approval', approvalId: 'a1', nonce: 'n'.repeat(32), toolCallId: 'c1', server: 'x', tool: 'create_issue', args: '{}', argsTruncated: false, expiresAt: '2026-12-20T00:00:00.000Z' },
  artifact_version: { type: 'artifact_version', artifactKind: 'deck', artifactId: 1, versionNo: 2, source: 'chat' },
  artifact_phase: { type: 'artifact_phase', artifactKind: 'deck', artifactId: null, phase: 'reviewing' },
  run: { type: 'run', runId: 'u', seq: 1 },
  run_end: { type: 'run_end', status: 'succeeded' },
  replay_end: { type: 'replay_end' },
  artifact_edit_refused: { type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: 1, reason: 'busy', phase: 'generating', retryAfterMs: 5 },
}

test('every turn event type has a schema and a passing sample; unknown extra keys pass through', () => {
  assert.deepEqual([...TURN_EVENT_TYPES].sort(), Object.keys(SAMPLES).sort())
  for (const [t, s] of Object.entries(SAMPLES)) {
    const r = turnEventSchema.safeParse({ ...s, future_field: 1 })
    assert.ok(r.success, `${t}: ${JSON.stringify(r.error?.issues)}`)
    assert.equal((r.data as Record<string, unknown>).future_field, 1)
  }
  const e: TurnEvent = { type: 'done' }
  assert.equal(e.type, 'done')
})

test('a frame of an unknown type or a known type with a wrong field is reported as an issue, not thrown', () => {
  const r = parseTurnEvents(`data: ${JSON.stringify({ type: 'nope' })}\n\ndata: ${JSON.stringify({ type: 'run', runId: 5, seq: 'x' })}\n\ndata: {"type":"done"}\n\n`)
  assert.equal(r.events.length, 1)
  assert.equal(r.issues.length, 2)
})

test('userEvents: stored events and control frames', () => {
  const ok = [
    { type: 'schedule_run_finished', seq: 1, at: '2026-01-01T00:00:00Z', scheduleId: 3, runId: 4, sessionId: null, status: 'succeeded' },
    { type: 'agent_run_finished', seq: 2, at: '2026-01-01T00:00:00Z', agentId: 3, runId: 4, sessionId: 9, status: 'failed' },
    { type: 'turn_finished', seq: 3, at: '2026-01-01T00:00:00Z', runId: 'r', sessionId: 9, status: 'cancelled' },
    { type: 'ready', v: 1, head: 3 },
    { type: 'resync', reason: 'gap' },
    { type: 'bye', reason: 'rotate' },
  ]
  for (const e of ok) assert.ok(userEventSchema.safeParse(e).success, JSON.stringify(e))
  assert.ok(!userEventSchema.safeParse({ type: 'resync', reason: 'x' }).success)
  assert.ok(!userEventSchema.safeParse({ type: 'ready', v: 2, head: 1 }).success)
})

test('errorBody', () => {
  assert.ok(errorBody.safeParse({ error: 'x' }).success)
  assert.ok(errorBody.safeParse({ error: 'invalid_body', code: 'invalid_body', issues: [{ path: 'a.b', code: 'invalid_type' }] }).success)
  assert.ok(!errorBody.safeParse({ code: 'x' }).success)
})

function run(schema: z.ZodType, body: unknown) {
  const req: any = { body }
  let status = 200
  let json: any
  let nexted = false
  const res: any = { status(c: number) { status = c; return res }, json(b: unknown) { json = b; return res } }
  validateBody(schema)(req, res, () => { nexted = true })
  return { status, json, nexted, req }
}

test('validateBody: valid body continues with the parsed value; invalid answers 400 with paths and codes only, never the submitted values', () => {
  const schema = z.object({ name: z.string(), n: z.number(), nested: z.object({ k: z.string() }) })
  const ok = run(schema, { name: 'a', n: 1, nested: { k: 'v' } })
  assert.equal(ok.nexted, true)
  const secret = 'sk-SECRET-VALUE-123'
  const bad = run(schema, { name: secret, n: secret, nested: { k: 5 } })
  assert.equal(bad.nexted, false)
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error, 'invalid_body')
  assert.equal(bad.json.code, 'invalid_body')
  assert.ok(bad.json.issues.length >= 2)
  for (const i of bad.json.issues) assert.deepEqual(Object.keys(i).sort(), ['code', 'path'])
  assert.ok(!JSON.stringify(bad.json).includes(secret))
  assert.ok(errorBody.safeParse(bad.json).success)
  const missing = run(schema, undefined)
  assert.equal(missing.status, 400)
})

test('client checkTurnEvent: strict throws without echoing values, lenient passes the frame through', async () => {
  const { checkTurnEvent } = await import('../../client/src/lib/turnEventParse.ts')
  const bad = { type: 'run', runId: 'SECRET-VALUE', seq: 'x' }
  assert.throws(() => checkTurnEvent(bad, true), (e: Error) => /off contract/.test(e.message) && !e.message.includes('SECRET-VALUE'))
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.equal(checkTurnEvent(bad, false), bad)
  } finally {
    console.warn = warn
  }
  assert.deepEqual(checkTurnEvent({ type: 'done' }, true), { type: 'done' })
})

test('C-06: the approval decision body is strict (nonce + approve|deny, nothing else) and the tool-class body takes read, write or null', async () => {
  const { toolApprovalDecisionBody, mcpToolClassBody } = await import('./toolApprovals.ts')
  assert.ok(toolApprovalDecisionBody.safeParse({ nonce: 'n'.repeat(32), decision: 'approve' }).success)
  assert.ok(toolApprovalDecisionBody.safeParse({ nonce: 'n'.repeat(32), decision: 'deny' }).success)
  for (const bad of [{}, { decision: 'approve' }, { nonce: 'short', decision: 'approve' }, { nonce: 'n'.repeat(32), decision: 'always' }, { nonce: 'n'.repeat(32), decision: 'approve', extra: 1 }, { nonce: 'n'.repeat(300), decision: 'deny' }, { nonce: 5, decision: 'deny' }]) {
    assert.equal(toolApprovalDecisionBody.safeParse(bad).success, false, JSON.stringify(bad))
  }
  assert.ok(mcpToolClassBody.safeParse({ class: 'read' }).success && mcpToolClassBody.safeParse({ class: null }).success)
  assert.equal(mcpToolClassBody.safeParse({ class: 'maybe' }).success, false)
  assert.equal(mcpToolClassBody.safeParse({}).success, false)
})

describe("redRound1", () => {
  // QA r1 (PR #414) RED tests, adopted: replay_end / artifact_edit_refused are valid turn events, token needs a payload, validateBody never echoes caller keys.

  test('turn contract accepts the replay_end event emitted by GET /api/turns/:id/events', () => {
    assert.equal(turnEventSchema.safeParse({ type: 'replay_end' }).success, true)
  })

  test('turn contract accepts the artifact_edit_refused event emitted during turns', () => {
    assert.equal(turnEventSchema.safeParse({ type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: '42', reason: 'busy', phase: 'editing', retryAfterMs: 1000 }).success, true)
    assert.equal(turnEventSchema.safeParse({ type: 'artifact_edit_refused', artifactKind: 'deck', artifactId: 7, reason: 'gone' }).success, true)
  })

  test('turn token event must contain a value or text payload', () => {
    assert.equal(turnEventSchema.safeParse({ type: 'token', value: 'delta' }).success, true)
    assert.equal(turnEventSchema.safeParse({ type: 'token', text: 'complete output' }).success, true)
    assert.equal(turnEventSchema.safeParse({ type: 'token' }).success, false)
  })

  function run(schema: z.ZodType, body: unknown) {
    let json: any
    const res: any = { status() { return res }, json(b: unknown) { json = b; return res } }
    validateBody(schema)({ body } as any, res, () => assert.fail('invalid body continued'))
    return json
  }

  test('validateBody does not echo caller-controlled record keys in issue paths', () => {
    const secret = 'sk-KEY-SECRET-123'
    const out = run(z.object({}).catchall(z.number()), { [secret]: 'invalid' })
    assert.equal(out.error, 'invalid_body')
    assert.equal(JSON.stringify(out).includes(secret), false)
    assert.deepEqual(out.issues[0].path, '*')
  })

  test('validateBody: record keys, array indexes and unknown strict keys become placeholders; schema keys stay; depth and length are capped', () => {
    const secret = 'sk-KEY-SECRET-456'
    const schema = z.object({ items: z.array(z.object({ name: z.string() })), map: z.record(z.string(), z.object({ n: z.number() })) })
    const out = run(schema, { items: [{ name: 1 }], map: { [secret]: { n: 'x' } } })
    const paths = out.issues.map((i: any) => i.path).sort()
    assert.deepEqual(paths, ['items.*.name', 'map.*.n'])
    assert.equal(JSON.stringify(out).includes(secret), false)
    const strict = run(z.object({ a: z.string() }).strict(), { a: 'ok', [secret]: 1 })
    assert.equal(JSON.stringify(strict).includes(secret), false)
    // depth cap
    let deep: z.ZodType = z.string()
    let body: any = 1
    for (let i = 0; i < 20; i++) { deep = z.object({ k: deep }); body = { k: body } }
    const d = run(deep, body)
    assert.ok(d.issues[0].path.split('.').length <= 8)
  })
})
