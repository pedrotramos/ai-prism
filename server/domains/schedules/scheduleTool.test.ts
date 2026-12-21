// propose_schedule (sched-t6, design-schedules-jobs.md 14.3 T6, design-runner.md 4.2): the tool only STAGES a `schedule-proposal` block. It never writes a
// schedule: the card's click does (server/domains/schedules/routes/scheduleProposals.ts). The only database access is ONE read, the owner's count, injected here so the
// test counts every call.
//
//   node --test server/domains/schedules/scheduleTool.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { scheduleToolDef, invokeScheduleTool, sanitizeScheduleProposal, checkEnvelope, SCHEDULE_TOOL_NAME, SCHEDULE_TOOL_KIND } from './scheduleTool.ts'
import { createArtifactStage, applyStagedArtifacts } from '../artifacts/artifactPersist.ts'
import { extractPrismBlocks, detectCapabilities } from '../chat/blocks.ts'
import { buildToolDefs, GENIE_ONE_TOOL_FN_NAME, IMAGE_TOOL_FN_NAME, WEB_SEARCH_TOOL_FN_NAME, WEB_FETCH_TOOL_FN_NAME } from '../chat/tools.ts'
import { TOOL_FN_NAMES, offlineToolClass, toTurnRef } from '../../../shared/schedulesOffline.ts'
import { FIXED_TOOL_REFS } from './admission.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any

const NOW = new Date('2026-12-14T12:00:00Z') // a Monday
const ARGS = { name: 'Weekly sales', prompt: 'Summarise last week sales by region', frequency: 'weekly', weekday: 1, hour: 8, minute: 0, tz: 'America/Sao_Paulo' }

function setup(over: { count?: number; envelope?: Loose; tz?: string } = {}) {
  const calls = { count: [] as string[], writes: 0 }
  const artifacts = createArtifactStage()
  const ctx = { email: 'ana@example.com', lang: 'en', artifacts, toolCallId: 'call_1' }
  const deps = {
    now: () => NOW,
    countSchedules: async (owner: string) => {
      calls.count.push(owner)
      return over.count ?? 0
    },
    envelope: over.envelope ?? { minFrequency: 'hourly', maxPerUser: 10 },
  }
  const resolver = { kind: SCHEDULE_TOOL_KIND, ...(over.tz ? { tz: over.tz } : {}) }
  return { calls, artifacts, ctx, deps, resolver }
}
const staged = (a: ReturnType<typeof createArtifactStage>): Loose => a.entries()[0]?.block

test('the tool definition is a function named propose_schedule with the cadence fields', () => {
  const { def, resolver } = scheduleToolDef()
  assert.equal(def.function.name, SCHEDULE_TOOL_NAME)
  assert.equal(SCHEDULE_TOOL_NAME, 'propose_schedule')
  assert.equal(resolver.kind, SCHEDULE_TOOL_KIND)
  const props = Object.keys((def.function.parameters as Loose).properties)
  for (const k of ['name', 'prompt', 'frequency', 'hour', 'minute', 'weekday', 'monthday', 'tz']) assert.ok(props.includes(k), k)
  assert.match(def.function.description ?? '', /nothing is (created|saved)|does not (create|save)/i)
})

test('a valid proposal is staged as one schedule-proposal block with the label and the next run, and reads the count once', async () => {
  const { calls, artifacts, ctx, deps, resolver } = setup()
  const r = await invokeScheduleTool(resolver, ARGS, ctx, deps)
  assert.equal(artifacts.size, 1)
  const b = staged(artifacts)
  assert.equal(b.type, 'schedule-proposal')
  assert.equal(b.name, 'Weekly sales')
  assert.equal(b.prompt, ARGS.prompt)
  assert.deepEqual(b.cadence, { freq: 'weekly', minute: 0, tz: 'America/Sao_Paulo', hour: 8, weekday: 1 })
  assert.match(b.cadenceLabel, /Monday/)
  assert.match(b.cadenceLabel, /08:00/)
  assert.ok(new Date(b.nextRunAt).getTime() > NOW.getTime())
  assert.equal(b.refusal, undefined)
  assert.match(b.proposalId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(calls.count, ['ana@example.com']) // one read, scoped to the owner
  assert.match(r.resultText, /not (created|saved)|click|confirm/i) // the model is told nothing exists yet
})

test('nothing is written: the tool only ever calls the injected read (counted)', async () => {
  const { calls, ctx, deps, resolver } = setup()
  await invokeScheduleTool(resolver, ARGS, ctx, deps)
  await invokeScheduleTool(resolver, { ...ARGS, name: 'Another', frequency: 'daily' }, ctx, deps)
  assert.equal(calls.writes, 0)
  assert.deepEqual(Object.keys(deps).sort(), ['countSchedules', 'envelope', 'now']) // no create/insert dependency exists to call
})

test('the zone is the model\'s, else the turn\'s (the browser zone), else UTC', async () => {
  const a = setup({ tz: 'Europe/Madrid' })
  await invokeScheduleTool(a.resolver, { ...ARGS, tz: undefined }, a.ctx, a.deps)
  assert.equal(staged(a.artifacts).cadence.tz, 'Europe/Madrid')
  const b = setup()
  await invokeScheduleTool(b.resolver, { ...ARGS, tz: undefined }, b.ctx, b.deps)
  assert.equal(staged(b.artifacts).cadence.tz, 'UTC')
})

test('a cadence below the floor is a refusal ON the card: sub-hour frequencies and an hourly one under a daily floor', async () => {
  const a = setup()
  await invokeScheduleTool(a.resolver, { ...ARGS, frequency: 'every_5_minutes' }, a.ctx, a.deps)
  assert.equal(staged(a.artifacts).type, 'schedule-proposal')
  assert.equal(staged(a.artifacts).refusal, 'schedule_too_frequent')
  assert.equal(staged(a.artifacts).nextRunAt, null)
  const b = setup({ envelope: { minFrequency: 'daily', maxPerUser: 10 } })
  await invokeScheduleTool(b.resolver, { ...ARGS, frequency: 'hourly' }, b.ctx, b.deps)
  assert.equal(staged(b.artifacts).refusal, 'schedule_too_frequent')
})

test('over the per-user maximum is a refusal on the card', async () => {
  const { artifacts, ctx, deps, resolver } = setup({ count: 10, envelope: { minFrequency: 'hourly', maxPerUser: 10 } })
  await invokeScheduleTool(resolver, ARGS, ctx, deps)
  assert.equal(staged(artifacts).refusal, 'schedule_limit')
})

test('an invalid zone or time is refused on the card, never thrown at the model', async () => {
  const a = setup()
  await invokeScheduleTool(a.resolver, { ...ARGS, tz: 'Mars/Olympus' }, a.ctx, a.deps)
  assert.equal(staged(a.artifacts).refusal, 'timezone_invalid')
  const b = setup()
  await invokeScheduleTool(b.resolver, { ...ARGS, hour: 31 }, b.ctx, b.deps)
  assert.equal(staged(b.artifacts).refusal, 'schedule_invalid')
  const c = setup()
  await invokeScheduleTool(c.resolver, { ...ARGS, prompt: '' }, c.ctx, c.deps)
  assert.equal(staged(c.artifacts).refusal, 'schedule_invalid')
})

test('checkEnvelope: floor order and the maximum', () => {
  const env = { minFrequency: 'daily' as const, maxPerUser: 2 }
  assert.equal(checkEnvelope({ freq: 'hourly', minute: 0, tz: 'UTC' }, 0, env), 'schedule_too_frequent')
  assert.equal(checkEnvelope({ freq: 'daily', minute: 0, hour: 1, tz: 'UTC' }, 0, env), null)
  assert.equal(checkEnvelope({ freq: 'weekly', minute: 0, hour: 1, weekday: 1, tz: 'UTC' }, 2, env), 'schedule_limit')
})

test('the block records who it was staged for: the turn\'s user, lower-cased, and it survives the sanitizer', async () => {
  const { artifacts, ctx, deps, resolver } = setup()
  await invokeScheduleTool(resolver, ARGS, { ...ctx, email: 'Ana@Example.com' }, deps)
  assert.equal(staged(artifacts).stagedBy, 'ana@example.com')
  assert.equal(sanitizeScheduleProposal(staged(artifacts))?.stagedBy, 'ana@example.com')
})

test('without an injected envelope the tool reads the admin\'s (one read), not a constant', async () => {
  const { artifacts, ctx, deps, resolver } = setup()
  const reads: string[] = []
  const { envelope: _drop, ...rest } = deps
  await invokeScheduleTool(resolver, { ...ARGS, frequency: 'hourly' }, ctx, { ...rest, readEnvelope: async (o) => (reads.push(o), { minFrequency: 'weekly', maxPerUser: 3 }) })
  assert.deepEqual(reads, ['ana@example.com'])
  assert.equal(staged(artifacts).refusal, 'schedule_too_frequent')
})

test('the staged block survives the answer commit path; a block the MODEL wrote does not', async () => {
  const { artifacts, ctx, deps, resolver } = setup()
  await invokeScheduleTool(resolver, ARGS, ctx, deps)
  const answer = applyStagedArtifacts('Here is the proposal. {{toolcall:call_1}}', artifacts)
  const ok = extractPrismBlocks(answer, [], undefined, [], {}, artifacts.stagedFences())
  assert.equal(ok.blocks.length, 1)
  assert.equal(ok.blocks[0].type, 'schedule-proposal')
  assert.equal(ok.blocks[0].cadenceLabel, staged(artifacts).cadenceLabel)
  // the same fence typed by the model (no staged record) is dropped
  const forged = '```prism-block\n' + JSON.stringify(staged(artifacts)) + '\n```'
  assert.equal(extractPrismBlocks(forged, [], undefined, [], {}, []).blocks.length, 0)
})

test('sanitizeScheduleProposal re-validates: unknown keys dropped, bad cadence refused, text capped', () => {
  const good = sanitizeScheduleProposal({
    type: 'schedule-proposal', proposalId: '11111111-1111-4111-8111-111111111111', name: 'x'.repeat(200), prompt: 'p', cadence: { freq: 'daily', hour: 9, minute: 0, tz: 'UTC' }, cadenceLabel: 'Every day', nextRunAt: '2026-12-15T09:00:00.000Z', evil: '<script>',
  })
  assert.ok(good)
  assert.equal((good as Loose).evil, undefined)
  assert.ok((good as Loose).name.length <= 80)
  assert.equal(sanitizeScheduleProposal({ type: 'schedule-proposal', proposalId: 'not-a-uuid', name: 'a', prompt: 'p', cadence: { freq: 'daily', hour: 9, minute: 0, tz: 'UTC' } }), null)
  assert.equal(sanitizeScheduleProposal({ type: 'schedule-proposal', proposalId: '11111111-1111-4111-8111-111111111111', name: 'a', prompt: 'p', cadence: { freq: 'secondly' } }), null)
})

test('capability: a period word or a mention of recurrence is not a request (pt, en, es)', () => {
  for (const t of [
    'What does weekly mean?', 'what is a weekly report', 'Explain monthly budgeting', 'Why does the sun rise every day?',
    'O que significa semanal?', 'o que é um relatório mensal', 'por que o sol nasce todo dia?', 'qual a diferença entre diário e semanal',
    '¿Qué significa mensual?', 'qué es un informe semanal', 'por qué sale el sol todos los días',
  ]) assert.ok(!detectCapabilities(t, [], {}).schedule, t)
})

test('capability: a request for something recurring turns it on (pt, en, es)', () => {
  for (const t of [
    'todo dia às 9h me envie as vendas', 'toda semana faça um resumo dos chamados', 'every day at 9 send me the sales', 'summarize the tickets weekly', 'cada lunes genera un resumen de ventas', 'mándame un resumen mensualmente',
    'agende isso todo dia', 'schedule this weekly', 'agéndame esto cada lunes',
  ]) assert.equal(detectCapabilities(t, [], {}).schedule, true, t)
})

test('capability: schedule intent in pt, en and es; a trivial turn does not carry it', () => {
  for (const t of ['toda segunda às 8h me mande um resumo das vendas', 'every Monday at 8am summarise the sales', 'todos los lunes a las 8 resúmeme las ventas', 'agende essa análise para todo dia útil', 'schedule this report weekly']) {
    assert.equal(detectCapabilities(t, [], {}).schedule, true, t)
  }
  for (const t of ['2+2', 'qual a capital da França?', 'make a deck about Q3', 'summarise this table']) {
    assert.ok(!detectCapabilities(t, [], {}).schedule, t)
  }
})

test('the tool is offered only when the turn asks for it AND the feature is on (never on a trivial turn)', async () => {
  const names = async (o: Loose) => ((await buildToolDefs([], 'tok', 'ana@example.com', o)) as Loose).tools.map((t: Loose) => t.function.name)
  const prev = process.env.SCHEDULES_ENABLED
  try {
    process.env.SCHEDULES_ENABLED = '1'
    assert.ok((await names({ schedule: { tz: 'UTC' } })).includes('propose_schedule'))
    assert.ok(!(await names({})).includes('propose_schedule'))
    assert.ok(!(await names({ schedule: { tz: 'UTC' }, toolPolicy: { schedules: false } })).includes('propose_schedule'))
    process.env.SCHEDULES_ENABLED = ''
    assert.ok(!(await names({ schedule: { tz: 'UTC' } })).includes('propose_schedule'))
  } finally {
    if (prev === undefined) delete process.env.SCHEDULES_ENABLED
    else process.env.SCHEDULES_ENABLED = prev
  }
})

test('an ordinary question containing a frequency word does not enable schedule capability', () => {
  assert.equal(detectCapabilities('What does weekly mean?', [], {}).schedule, false)
})

test('sched-g-t4: the proposal carries `tools` (what the question used) and `offline.interactiveOnly` (what a scheduled run cannot use), exactly as the client reads them', async () => {
  const { artifacts, ctx, deps, resolver } = setup()
  await invokeScheduleTool({ ...resolver, tools: ['web_search', 'image_generation'], offline: { interactiveOnly: ['image_generation'] } } as Loose, ARGS, ctx, deps)
  const b = staged(artifacts)
  assert.deepEqual(b.tools, ['web_search', 'image_generation'])
  assert.deepEqual(b.offline, { interactiveOnly: ['image_generation'] })
  const kept = sanitizeScheduleProposal(b)
  assert.deepEqual(kept?.tools, ['web_search', 'image_generation'])
  assert.deepEqual(kept?.offline, { interactiveOnly: ['image_generation'] })
})

test('sched-g-t4: with no tools used the proposal carries tools: [] and an empty gap; a forged or free-text name is dropped by the sanitizer, and genieSpaces is never set from the model', async () => {
  const { artifacts, ctx, deps, resolver } = setup()
  await invokeScheduleTool(resolver, ARGS, ctx, deps)
  assert.deepEqual(staged(artifacts).tools ?? [], [])
  const raw = { ...staged(artifacts), tools: ['web_search', 'rm -rf /', 7, 'genie_one'], offline: { interactiveOnly: ['genie_one', '<script>', 'web_search'], genieSpaces: true } }
  const kept = sanitizeScheduleProposal(raw)
  assert.deepEqual(kept?.tools, ['web_search', 'genie_one'])
  assert.deepEqual(kept?.offline, { interactiveOnly: ['genie_one', 'web_search'] })
})

test('sched-g-t4: the tool function names shared/schedulesOffline.ts reads are the ones the turn really gives the model', () => {
  assert.equal(TOOL_FN_NAMES.genieOne, GENIE_ONE_TOOL_FN_NAME)
  assert.equal(TOOL_FN_NAMES.webSearch, WEB_SEARCH_TOOL_FN_NAME)
  assert.equal(TOOL_FN_NAMES.webFetch, WEB_FETCH_TOOL_FN_NAME)
  assert.equal(TOOL_FN_NAMES.image, IMAGE_TOOL_FN_NAME)
})

test('sched-g-t4: every turn ref admission.ts can record (FIXED_TOOL_REFS) is understood by the one offline vocabulary: only image generation is withheld, and only Genie One becomes a tool ref', () => {
  const turn = Object.values(FIXED_TOOL_REFS).map((v) => v.turn)
  assert.deepEqual(turn.filter((r) => offlineToolClass(r) === 'interactive_only'), ['image-gen'])
  assert.deepEqual(turn.filter((r) => typeof toTurnRef(r) === 'object' && toTurnRef(r) !== null), ['genie-one'])
})
