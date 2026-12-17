// sched-g-journey-fix, defects 2 and 3 (design-schedules-jobs.md §15.5): the card's dismiss button says "Agora não", the cadence line is human ("A cada hora") and the next run
// reads "hoje às 15:00 (horário de Brasília)": a relative day, a time and a human zone name, from Intl in the user's locale and the schedule's zone.
//
//   node --test client/src/lib/scheduleProposalCopy.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nextRunText, proposalCadenceLine } from './scheduleUi.ts'

type Cat = Record<string, string>
const { PARTS } = (await import('./locales/index.ts')) as unknown as { PARTS: Record<string, Record<string, Cat>> }
const tFor = (lang: string) => (k: string, v?: Record<string, string | number>) => {
  const s = PARTS[lang]!.schedules![k]
  assert.ok(s, `${lang} ${k}`)
  return s.replace(/\{(\w+)\}/g, (_, n) => String(v?.[n] ?? `{${n}}`))
}
// 14:00 in Brasília
const NOW = new Date('2026-12-16T17:00:00.000Z')
const SP = 'America/Sao_Paulo'

test('dismiss reads "Agora não" / "Not now" / "Ahora no"', () => {
  assert.equal(PARTS.pt!.schedules!['schedules.proposal.dismiss'], 'Agora não')
  assert.equal(PARTS.en!.schedules!['schedules.proposal.dismiss'], 'Not now')
  assert.equal(PARTS.es!.schedules!['schedules.proposal.dismiss'], 'Ahora no')
})

test('next run, pt: relative day + time + a human zone name (§15.5)', () => {
  const t = tFor('pt')
  assert.equal(nextRunText('2026-12-16T18:00:00.000Z', SP, 'pt', t, NOW), 'hoje às 15:00 (horário de Brasília)')
  assert.equal(nextRunText('2026-12-17T11:00:00.000Z', SP, 'pt', t, NOW), 'amanhã às 08:00 (horário de Brasília)')
  assert.equal(nextRunText('2026-12-16T18:00:00.000Z', SP, 'pt', t, NOW, false), 'hoje às 15:00')
})

test('next run: the day is the day in the schedule\'s zone, not the browser\'s', () => {
  const t = tFor('pt')
  // 01:00Z on the 17th is still the 16th at 22:00 in Brasília, so it is "hoje"
  assert.match(nextRunText('2026-12-17T01:00:00.000Z', SP, 'pt', t, NOW), /^hoje às 22:00/)
})

test('next run, further out: weekday and date instead of a relative word', () => {
  const t = tFor('pt')
  const s = nextRunText('2026-12-21T11:00:00.000Z', SP, 'pt', t, NOW)
  assert.match(s, /^segunda-feira, 21 de dezembro às 08:00 \(horário de Brasília\)$/)
})

test('next run, en and es', () => {
  assert.equal(nextRunText('2026-12-16T18:00:00.000Z', SP, 'en', tFor('en'), NOW), 'today at 3:00 PM (Brasilia Time)')
  assert.equal(nextRunText('2026-12-17T11:00:00.000Z', SP, 'en', tFor('en'), NOW), 'tomorrow at 8:00 AM (Brasilia Time)')
  assert.equal(nextRunText('2026-12-16T18:00:00.000Z', SP, 'es', tFor('es'), NOW), 'hoy a las 15:00 (hora de Brasilia)')
})

test('next run never prints the IANA id or a GMT offset for a zone Intl can name; an unusable zone falls back to the id', () => {
  const t = tFor('pt')
  assert.doesNotMatch(nextRunText('2026-12-16T18:00:00.000Z', SP, 'pt', t, NOW), /America|Sao_Paulo|GMT/)
  assert.doesNotMatch(nextRunText('2026-12-16T18:00:00.000Z', 'UTC', 'pt', t, NOW), /GMT\+/)
  assert.match(nextRunText('2026-12-16T18:00:00.000Z', 'Not/AZone', 'pt', t, NOW), /Not\/AZone|\d{2}:\d{2}/)
})

test('cadence line: "A cada hora" at minute 0, never the minute or the zone id; the other presets stay in words', () => {
  const t = tFor('pt')
  assert.equal(proposalCadenceLine({ freq: 'hourly', minute: 0, tz: SP }, t), 'A cada hora')
  assert.equal(proposalCadenceLine({ freq: 'hourly', minute: 15, tz: SP }, t), 'A cada hora, no minuto 15')
  assert.equal(proposalCadenceLine({ freq: 'daily', hour: 8, minute: 0, tz: SP }, t), 'Todo dia às 08:00')
  assert.equal(proposalCadenceLine({ freq: 'hourly', minute: 0, tz: SP }, tFor('en')), 'Every hour')
  assert.equal(proposalCadenceLine({ freq: 'hourly', minute: 0, tz: SP }, tFor('es')), 'Cada hora')
})

test('the new copy keeps the catalog rule: no job, notebook, workflow, workspace, token or OAuth', () => {
  const BAN = /\b(jobs?|notebooks?|workflows?|workspaces?|tokens?|o-?auth\s*2?)\b/i
  for (const lang of ['pt', 'en', 'es']) for (const k of ['schedules.proposal.when', 'schedules.proposal.whenNoZone', 'schedules.proposal.dismiss']) assert.doesNotMatch(PARTS[lang]!.schedules![k] ?? '', BAN)
})
