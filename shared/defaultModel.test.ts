// One source of truth for "which model is the default" (client picker badge, new chats, reset-to-default, and the server's
// no-model request). With Smart Routing available the default is Auto; otherwise the first catalog model, as before.
//   node --test shared/defaultModel.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { AUTO_MODEL, defaultChatModelId, isDefaultEntry, isAutoRequest, newChatModelId } from './defaultModel.ts'

const models = [{ id: 'sonnet' }, { id: 'opus' }, { id: 'haiku' }]

test('routing on: the default is Auto; routing off: the admin default (first model), exactly as before', () => {
  assert.equal(defaultChatModelId(models, true), AUTO_MODEL)
  assert.equal(defaultChatModelId(models, false), 'sonnet')
  assert.equal(defaultChatModelId([], true), AUTO_MODEL)
  assert.equal(defaultChatModelId([], false), undefined)
})

test('the default badge goes to exactly one entry: Auto when routing is on, the first model when off', () => {
  assert.equal(isDefaultEntry(AUTO_MODEL, models, true), true)
  assert.equal(isDefaultEntry('sonnet', models, true), false, 'Sonnet loses the badge')
  assert.equal(isDefaultEntry(AUTO_MODEL, models, false), false)
  assert.equal(isDefaultEntry('sonnet', models, false), true)
  assert.equal(isDefaultEntry('opus', models, false), false)
})

test('a new chat: an explicit preference that is still valid wins; anything else resolves to the default', () => {
  assert.equal(newChatModelId({ preferred: 'opus', models, routingAvailable: true }), 'opus', 'explicit choice kept with routing on')
  assert.equal(newChatModelId({ preferred: 'opus', models, routingAvailable: false }), 'opus')
  assert.equal(newChatModelId({ preferred: AUTO_MODEL, models, routingAvailable: true }), AUTO_MODEL)
  assert.equal(newChatModelId({ preferred: AUTO_MODEL, models, routingAvailable: false }), 'sonnet', 'Auto preference, routing turned off: falls back')
  assert.equal(newChatModelId({ preferred: 'gone', models, routingAvailable: true }), AUTO_MODEL, 'removed model: the default')
  assert.equal(newChatModelId({ preferred: 'gone', models, routingAvailable: false }), 'sonnet')
  for (const none of [undefined, null, '']) assert.equal(newChatModelId({ preferred: none, models, routingAvailable: true }), AUTO_MODEL)
  assert.equal(newChatModelId({ preferred: undefined, models, routingAvailable: false }), 'sonnet')
})

test('server: a request with no model is Auto only while routing is available; "auto" literal and a concrete model keep their meaning', () => {
  for (const none of [undefined, null, '']) {
    assert.equal(isAutoRequest(none, true), true, `${String(none)} + on`)
    assert.equal(isAutoRequest(none, false), false, `${String(none)} + off`)
  }
  assert.equal(isAutoRequest('auto', true), true)
  assert.equal(isAutoRequest('auto', false), true, 'the sentinel itself is decided by the policy mode, as today')
  assert.equal(isAutoRequest('opus', true), false, 'an explicit model is never routed')
  assert.equal(isAutoRequest(42, true), false, 'a non-string model is not Auto')
})
