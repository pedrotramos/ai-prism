// "Ele não precisa ter visibilidade de que é um job." (the user, design-schedules-jobs.md 14): no user-visible schedules string says
// job, notebook or workflow, in any language. Whole-word, case-insensitive; "trabalho" is the pt translation of job, but 14.2 uses it
// for nothing (the copy says "tarefa"), so it is not banned here: ordinary pt prose may use it.
//
//   node --test client/src/lib/locales/schedules.copy.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'

const BANNED = /\b(jobs?|notebooks?|workflows?)\b/i

test('no schedules string says job, notebook or workflow in pt, en or es', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  for (const lang of ['pt', 'en', 'es']) {
    const cat = PARTS[lang]!.schedules
    assert.ok(cat && Object.keys(cat).length > 20, `${lang} has a schedules catalog`)
    for (const [k, v] of Object.entries(cat)) assert.doesNotMatch(v, BANNED, `${lang} ${k}`)
  }
})

test('the guard bites: the pattern matches the three banned words in any case and not their neighbours', () => {
  for (const s of ['a Job', 'the NOTEBOOK', 'workflows run', 'Open the notebook.']) assert.match(s, BANNED)
  for (const s of ['jobless', 'workflowish', 'tarefas', 'trabalho']) assert.doesNotMatch(s, BANNED)
})

test('the D63 hover and the §14.2 anchors are present in the three languages', async () => {
  const { PARTS } = (await import('./index.ts')) as unknown as { PARTS: Record<string, Record<string, Record<string, string>>> }
  assert.equal(PARTS.pt!.schedules!['schedules.off.hover'], 'Agendamentos não foram configurados pelo administrador.')
  assert.equal(PARTS.pt!.schedules!['schedules.activate.title'], 'Ativar agendamentos')
  assert.equal(PARTS.pt!.schedules!['schedules.degraded.title'], 'Agendamentos instáveis')
  for (const lang of ['en', 'es']) assert.ok(PARTS[lang]!.schedules!['schedules.off.hover'])
})
