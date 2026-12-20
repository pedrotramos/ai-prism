// QA r1 (PR #414) RED tests, adopted: replay_end / artifact_edit_refused are valid turn events, token needs a payload, validateBody never echoes caller keys.
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { turnEventSchema } from './turnEvents.ts'
import { validateBody } from '../../server/middleware/validate.ts'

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
