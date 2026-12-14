// Model picker polish (D147): (1) the "Auto → model" meta chip never renders a raw i18n key and drops the effort segment when
// there is nothing to say, (2) Auto / Smart Routing wears the Brain glyph (not the Sparkle that reads as a spinner).
// Run: node --test client/src/lib/modelPickerPolish.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EFFORT_CHOICES } from './reasoningEffort.ts'
import { routeChipLevel } from './modelRouting.ts'
import { PARTS } from './locales/index.ts'

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

test('routeChipLevel: only a real level (low|medium|high) is shown; none / absent / unknown = no segment', () => {
  for (const l of ['low', 'medium', 'high']) assert.equal(routeChipLevel(l), l)
  for (const l of ['none', 'default', 'auto', '', 'bogus', null, undefined]) assert.equal(routeChipLevel(l as string | null | undefined), null, String(l))
})

test('every effort value the picker can render has a label in pt, en and es (no literal modelPicker.effort.* key)', () => {
  for (const lang of ['pt', 'en', 'es'] as const) {
    const cat = Object.assign({}, ...Object.values(PARTS[lang] as Record<string, Record<string, string>>)) as Record<string, string>
    for (const v of [...EFFORT_CHOICES, 'none', 'default']) {
      const key = `modelPicker.effort.${v}`
      assert.ok(typeof cat[key] === 'string' && cat[key]!.length > 0, `${lang}: ${key} missing`)
    }
    assert.ok(cat['message.routeChipPlain'] && !cat['message.routeChipPlain'].includes('{level}'), `${lang}: message.routeChipPlain`)
  }
})

test('Auto uses the Brain icon in the trigger, the menu entry and the meta chip; Sparkle is gone from the picker', () => {
  assert.match(src('../components/Icons.tsx'), /export const Brain = /)
  const picker = src('../components/ModelPicker.tsx')
  assert.ok(!picker.includes('Icon.Sparkle'), 'ModelPicker still uses Sparkle')
  assert.equal(picker.split('Icon.Brain').length - 1, 2, 'trigger + menu entry')
  const msg = src('../components/Message.tsx')
  const chip = msg.slice(msg.indexOf('data-testid="route-chip"'), msg.indexOf('data-testid="route-chip"') + 600)
  assert.ok(chip.includes('Icon.Brain'), 'route chip icon')
  assert.ok(chip.includes('chipLevel') && msg.includes('routeChipLevel(routeChip.effort)'), 'route chip goes through routeChipLevel')
})

test('Brain and Sparkle carry their own data-icon identity (the e2e spec reads it from the DOM)', () => {
  const icons = src('../components/Icons.tsx')
  assert.match(icons, /export const Brain = [\s\S]*?data-icon="brain"/)
  assert.match(icons, /export const Sparkle = [\s\S]*?data-icon="sparkle"/)
})
