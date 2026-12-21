// SK2: the three modes of a released UC skill and how the user's default, the chat's override and the author's cap combine.
//
//   node --test server/domains/skills/ucSkills/modes.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_MODE, SKILL_MODES, effectiveMode, isSkillMode, parseSkillModes } from './modes.ts'

test('the modes are auto | manual | off and a skill nobody configured reads as manual (nothing steers the model until the user chooses)', () => {
  assert.deepEqual([...SKILL_MODES], ['auto', 'manual', 'off'])
  assert.equal(DEFAULT_MODE, 'manual')
  assert.equal(isSkillMode('auto'), true)
  assert.equal(isSkillMode('always'), false, 'there is no always mode')
  assert.equal(isSkillMode(undefined), false)
})

test('effectiveMode: the chat override wins over the user default, which wins over the manual default', () => {
  const free = { disableModelInvocation: false }
  assert.equal(effectiveMode(free, null, null), 'manual')
  assert.equal(effectiveMode(free, 'auto', null), 'auto')
  assert.equal(effectiveMode(free, 'auto', 'off'), 'off')
  assert.equal(effectiveMode(free, 'off', 'auto'), 'auto')
})

test('effectiveMode: a skill whose frontmatter says disable-model-invocation never reaches auto, from the user or from the chat', () => {
  const capped = { disableModelInvocation: true }
  assert.equal(effectiveMode(capped, 'auto', null), 'manual')
  assert.equal(effectiveMode(capped, null, 'auto'), 'manual')
  assert.equal(effectiveMode(capped, 'off', 'auto'), 'manual', 'the chat asks for auto, the cap lowers it to manual')
  assert.equal(effectiveMode(capped, 'auto', 'off'), 'off', 'the cap never raises a mode')
})

test('parseSkillModes: a map of release id to mode, nothing else', () => {
  assert.deepEqual(parseSkillModes({ '12': 'auto', '7': 'off' }), { '12': 'auto', '7': 'off' })
  assert.deepEqual(parseSkillModes({}), {})
  for (const bad of [null, [], 'auto', 5, { x: 'auto' }, { '1': 'always' }, { '1': 1 }, { '-1': 'auto' }, { '1.5': 'auto' }, JSON.parse('{"__proto__":"auto"}')]) {
    assert.equal(parseSkillModes(bad), null, JSON.stringify(bad))
  }
  const many = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [String(i + 1), 'auto']))
  assert.equal(parseSkillModes(many), null, 'at most 200 entries')
})
