// The chart system skill's copy names the two map types in every UI language, and so does the server's own (pt-BR) text.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PARTS } from './locales/index.ts'
import { SYSTEM_SKILLS } from '../../../server/blocks.ts'

const KEY = 'skills.system.chart-generation.description'

test('the chart skill description mentions maps in pt, en and es', () => {
  const re = { pt: /mapas?/i, en: /maps?/i, es: /mapas?/i }
  for (const l of ['pt', 'en', 'es'] as const) assert.match((PARTS[l].settings as Record<string, string>)[KEY]!, re[l], l)
})

test('the server skill description (pt-BR) mentions maps too', () => {
  const s = (SYSTEM_SKILLS as Array<{ name: string; description: string }>).find((x) => x.name === 'chart-generation')!
  assert.match(s.description, /mapas?/i)
})
