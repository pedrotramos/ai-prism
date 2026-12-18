import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeNotification, markedRead, unreadCount } from './notificationsLogic.ts'

const n = (id: number, kind: string, payload: Record<string, unknown> = {}, readAt: number | null = null) => ({ id, kind, payload, createdAt: id, readAt })

test('the three share decisions have a title key, and the reason travels as text', () => {
  const a = describeNotification(n(1, 'agent.share.approved', { agentId: 7, version: 3, scope: 'workspace' }))
  assert.equal(a.titleKey, 'notifications.agentShare.approved')
  assert.deepEqual(a.vars, { id: '7', version: '3', scope: 'notifications.scope.workspace' })
  assert.equal(a.reason, null)
  assert.equal(a.href, '#/agents/studio/7')
  const r = describeNotification(n(2, 'agent.share.rejected', { agentId: 7, version: 3, scope: 'account', reason: '<b>no</b>' }))
  assert.equal(r.titleKey, 'notifications.agentShare.rejected')
  assert.equal(r.reason, '<b>no</b>', 'returned as is; React renders it as text')
  assert.equal(describeNotification(n(3, 'agent.share.revoked', { agentId: 7 })).titleKey, 'notifications.agentShare.revoked')
})

test('an unknown kind or a malformed payload still gives a row and never throws', () => {
  const x = describeNotification(n(4, 'schedule.paused', null as never))
  assert.equal(x.titleKey, 'notifications.generic')
  assert.equal(x.href, null)
  const y = describeNotification(n(5, 'agent.share.approved', { agentId: 'not-a-number', reason: 5 }))
  assert.equal(y.href, null, 'no link to a made-up agent id')
  assert.equal(y.reason, null)
})

test('the badge counts the unread rows; 0 hides it', () => {
  assert.equal(unreadCount([n(1, 'a'), n(2, 'a', {}, 5), n(3, 'a')]), 2)
  assert.equal(unreadCount([]), 0)
})

test('marking one row read stamps it and keeps the others', () => {
  const out = markedRead([n(1, 'a'), n(2, 'a')], 2, 99)
  assert.equal(out[1]!.readAt, 99)
  assert.equal(out[0]!.readAt, null)
  assert.equal(markedRead(out, 2, 123)[1]!.readAt, 99, 'already read stays as it was')
})

test('a decision that carries the agent name says the name, as text; without it the id is used', () => {
  const v = describeNotification(n(7, 'agent.share.approved', { agentId: 7, agentName: '<i>Sales</i> desk', version: 3, scope: 'account' }))
  assert.equal(v.titleKey, 'notifications.agentShare.approvedNamed')
  assert.deepEqual(v.vars, { name: '<i>Sales</i> desk', id: '7', version: '3', scope: 'notifications.scope.account' })
  assert.equal(describeNotification(n(8, 'agent.share.rejected', { agentId: 7, agentName: 'A', version: 1 })).titleKey, 'notifications.agentShare.rejectedNamed')
  assert.equal(describeNotification(n(9, 'agent.share.revoked', { agentId: 7, agentName: 'A', version: 1 })).titleKey, 'notifications.agentShare.revokedNamed')
  // an empty, blank or non-string name is no name; a long one is cut
  for (const bad of ['', '   ', 5, null, {}]) assert.equal(describeNotification(n(10, 'agent.share.approved', { agentId: 7, agentName: bad })).titleKey, 'notifications.agentShare.approved')
  assert.equal(describeNotification(n(11, 'agent.share.approved', { agentId: 7, agentName: 'x'.repeat(500) })).vars.name!.length, 80)
})

test('share.revoked (an administrator revoked a share of yours) has its own title and carries the reason as text', () => {
  const v = describeNotification(n(9, 'share.revoked', { reason: '<img src=x onerror=alert(1)>', shareId: 4 }))
  assert.equal(v.titleKey, 'notifications.share.revoked')
  assert.equal(v.reason, '<img src=x onerror=alert(1)>', 'returned as is; React renders it as text')
  assert.equal(v.href, null, 'a revoked share has nowhere to open')
  assert.equal(describeNotification(n(10, 'share.revoked', { reason: 7 })).reason, null)
  assert.equal(describeNotification(n(11, 'share.revoked', null as never)).titleKey, 'notifications.share.revoked')
})
