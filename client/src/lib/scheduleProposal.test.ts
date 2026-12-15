// The proposal card's click (sched-t6): what is sent (only the text and the cadence, never a status or an owner) and what each answer means.
// Pure: fetch is injected, so the tests count requests.
//
//   node --test client/src/lib/scheduleProposal.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { acceptBody, acceptProposal, refusalKey } from './scheduleProposal.ts'
import type { ProposalBlock } from './scheduleProposal.ts'

const block = (over: Partial<ProposalBlock> = {}): ProposalBlock => ({
  type: 'schedule-proposal', proposalId: '11111111-1111-4111-8111-111111111111', name: 'Weekly sales', prompt: 'Summarise', cadence: { freq: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'UTC' },
  cadenceLabel: 'Every Monday at 08:00 (UTC)', nextRunAt: '2026-12-21T08:00:00.000Z', language: 'en', ...over,
})
const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

test('the request carries the proposal id and nothing else: the server reads the text from its own record', () => {
  assert.deepEqual(acceptBody(block()), { proposalId: '11111111-1111-4111-8111-111111111111' })
})

test('a created schedule says whether the activation is still needed', async () => {
  assert.deepEqual(await acceptProposal(block(), reply(201, { id: '5', status: 'paused_system', needsActivation: true })), { kind: 'created', id: '5', needsActivation: true })
  assert.deepEqual(await acceptProposal(block(), reply(201, { id: '5', status: 'active', needsActivation: false })), { kind: 'created', id: '5', needsActivation: false })
})

test('already created (200) is its own answer; the envelope refusals carry their code; anything else is a failure', async () => {
  assert.deepEqual(await acceptProposal(block(), reply(200, { id: '5', alreadyCreated: true, status: 'active', needsActivation: false })), { kind: 'exists', id: '5', needsActivation: false })
  assert.deepEqual(await acceptProposal(block(), reply(422, { code: 'schedule_too_frequent' })), { kind: 'refused', code: 'schedule_too_frequent' })
  assert.deepEqual(await acceptProposal(block(), reply(409, { code: 'schedule_limit' })), { kind: 'refused', code: 'schedule_limit' })
  assert.deepEqual(await acceptProposal(block(), reply(404, { code: 'schedules_disabled' })), { kind: 'refused', code: 'schedules_disabled' })
  assert.deepEqual(await acceptProposal(block(), reply(410, { code: 'proposal_expired' })), { kind: 'refused', code: 'proposal_expired' })
  assert.deepEqual(await acceptProposal(block(), reply(404, { code: 'proposal_not_found' })), { kind: 'refused', code: 'proposal_not_found' })
  assert.deepEqual(await acceptProposal(block(), reply(500, { error: 'internal_error' })), { kind: 'failed' })
  assert.deepEqual(await acceptProposal(block(), async () => { throw new Error('offline') }), { kind: 'failed' })
})

test('a block that already carries a refusal is never sent', async () => {
  let sent = 0
  const r = await acceptProposal(block({ refusal: 'schedule_limit' }), async () => { sent++; return new Response('{}') })
  assert.equal(sent, 0)
  assert.deepEqual(r, { kind: 'refused', code: 'schedule_limit' })
})

test('every refusal maps to a catalog key; unknown codes read as the generic one', () => {
  assert.equal(refusalKey('schedule_too_frequent'), 'schedules.proposal.refused.schedule_too_frequent')
  assert.equal(refusalKey('schedule_limit'), 'schedules.proposal.refused.schedule_limit')
  assert.equal(refusalKey('proposal_used'), 'schedules.proposal.refused.proposal_used')
  assert.equal(refusalKey('anything_else'), 'schedules.proposal.refused.generic')
})
