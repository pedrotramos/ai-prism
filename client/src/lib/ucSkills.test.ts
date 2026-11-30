// SK2: the client's reading of the released UC skills the server lists (GET /api/skills -> uc[]): what the "/" menu may offer, what the
// chat override changes, and the modes a control may offer for a skill the author capped.
//
//   node --test client/src/lib/ucSkills.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { allowedModes, applySessionModes, slashSkillsFrom } from './ucSkills.ts'
import type { UcSkillEntry } from './ucSkills.ts'
import { slashMenuItems } from './slashCommands.ts'

const entry = (over: Partial<UcSkillEntry>): UcSkillEntry => ({
  id: 1,
  skillName: 'sales-review',
  title: 'Sales review',
  description: 'Review a sales deck',
  access: 'ok',
  mode: 'manual',
  sessionMode: null,
  effective: 'manual',
  capped: false,
  changed: false,
  ...over,
})

test('the "/" menu offers the skills the caller can read whose mode is not off, by their short name, with the pickable id uc:<release id>', () => {
  const list = [
    entry({ id: 1, skillName: 'a-manual', mode: 'manual', effective: 'manual' }),
    entry({ id: 2, skillName: 'b-auto', mode: 'auto', effective: 'auto' }),
    entry({ id: 3, skillName: 'c-off', mode: 'off', effective: 'off' }),
    entry({ id: 4, skillName: 'd-denied', access: 'denied', effective: 'manual' }),
    entry({ id: 5, skillName: 'e-unknown', access: 'unknown', effective: 'auto' }),
  ]
  const skills = slashSkillsFrom(list)
  assert.deepEqual(skills.map((s) => [s.id, s.name]), [['uc:1', 'a-manual'], ['uc:2', 'b-auto']])
  assert.ok(skills.every((s) => s.enabled !== false))
})

test('a denied or unknown skill never reaches the menu body, whatever its mode', () => {
  const skills = slashSkillsFrom([entry({ access: 'denied', mode: 'auto', effective: 'auto' }), entry({ id: 2, access: 'unknown', effective: 'manual' })])
  assert.deepEqual(skills, [])
})

test('the menu lists them as skills and a typed "/name" finds one', () => {
  const skills = slashSkillsFrom([entry({ id: 9, skillName: 'sales-review' })])
  const items = slashMenuItems('/sales', { t: (k: string) => k, available: new Set<string>(), skills, models: [] })
  assert.deepEqual(items?.map((i) => [i.kind, i.label]), [['skill', '/sales-review']])
})

test('applySessionModes: a chat override replaces the effective mode of that skill (capped at manual) and leaves the others', () => {
  const list = [entry({ id: 1, mode: 'auto', effective: 'auto' }), entry({ id: 2, mode: 'manual', effective: 'manual', capped: true })]
  const out = applySessionModes(list, { '1': 'off', '2': 'auto' })
  assert.deepEqual(out.map((e) => [e.id, e.sessionMode, e.effective]), [[1, 'off', 'off'], [2, 'auto', 'manual']])
  assert.deepEqual(applySessionModes(list, {}).map((e) => e.effective), ['auto', 'manual'])
})

test('allowedModes: a capped skill offers off and manual only', () => {
  assert.deepEqual(allowedModes(entry({ capped: false })), ['auto', 'manual', 'off'])
  assert.deepEqual(allowedModes(entry({ capped: true })), ['manual', 'off'])
})
