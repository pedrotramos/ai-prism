// One run of a user's schedule (v2-scope runner-t4, design §4.4, D61): from a claimed run to an outcome, with every dependency injected.
// D61: it runs with the OWNER's own token on the 'schedule' route and NEVER with the app's service principal (not the model, not the data, not web search);
// the chat and the usage rows are the owner's, the events go through the turn runner, and an outcome carries codes and ids only: never the name or prompt (D48).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { executeScheduleRun, persistHeadlessTurn, runScheduleTitle, SCHEDULE_PERMANENT_ERRORS } from './scheduleRun.ts'
import type { ClaimedScheduleRun, ScheduleRunDeps } from './scheduleRun.ts'
import { currentRunAs, currentRunRoute } from '../runIdentity.ts'

const OWNER_TOKEN = 'owner-obo-token'
const SP_TOKEN = 'sp-token-must-never-appear'
import { currentUsageScope } from '../usage.ts'
import { createTurnRunner } from '../turnRunner.ts'

const RUN: ClaimedScheduleRun = {
  runId: '9', scheduleId: '5', ownerEmail: 'ana@test.invalid', trigger: 'schedule', slotAt: '2026-12-07T11:00:30.000Z',
  cadence: { freq: 'daily', minute: 0, hour: 8, tz: 'America/Sao_Paulo' }, tools: ['web_search'], model: 'm1', needsUserIdentity: false, instanceId: 'inst-1',
}
const LIVE = { status: 'active', needsUserIdentity: false, cadence: RUN.cadence, tools: ['web_search'], model: 'm1', name: 'Resumo CANARY-7f3e', prompt: 'prompt CANARY-7f3e', language: 'pt' as const }

function deps(over: Partial<ScheduleRunDeps> = {}) {
  const calls = { session: [] as any[], user: [] as any[], turn: [] as any[], readSchedule: 0, tokens: [] as string[] }
  const seen = (t: string) => void calls.tokens.push(t) // every token any dependency was handed
  const d: ScheduleRunDeps = {
    readSchedule: async (_o, t) => (seen(t), calls.readSchedule++, LIVE),
    admissionContext: async (_o, t) => (seen(t), { toolPolicy: {}, catalog: new Map() }),
    ownerEnabledTools: async (_o, t) => (seen(t), null),
    resolveModel: async (_o, t, m) => (seen(t), m ?? 'default-model'),
    createSession: async (_o, t, o) => (seen(t), calls.session.push(o), '77'),
    addUserMessage: async (_o, t, o) => (seen(t), void calls.user.push(o)),
    runTurn: async (input) => {
      seen(input.token)
      calls.turn.push({ input, as: currentRunAs(), route: currentRunRoute(), scope: !!currentUsageScope() })
      return { status: 'ok', messageId: '88', finishReason: 'stop', stoppedEarly: null, toolNames: ['web_search', 'made_up'], errorCode: null, turnRunId: 'tr-1' }
    },
    heartbeatMs: 30_000,
    now: () => Date.parse('2026-12-07T11:00:31.000Z'),
    ...over,
  }
  return { d, calls }
}
const run = (d: ScheduleRunDeps, r: ClaimedScheduleRun = RUN, o: Partial<{ maxRunCostUsd: number; timeoutMs: number; signal: AbortSignal }> = {}) =>
  executeScheduleRun(r, { userToken: OWNER_TOKEN, signal: o.signal ?? new AbortController().signal, maxRunCostUsd: o.maxRunCostUsd ?? 1, timeoutMs: o.timeoutMs ?? 60_000, deps: d })

test('a run creates ONE chat titled "<name> · date (tz)" with the prompt as the user message, runs as the OWNER on the schedule route, and returns ids and codes only', async () => {
  const { d, calls } = deps()
  const out = await run(d)
  assert.deepEqual(calls.session.map((s) => s.title), [runScheduleTitle('Resumo CANARY-7f3e', RUN.slotAt, 'America/Sao_Paulo')])
  assert.equal(calls.session[0].title, 'Resumo CANARY-7f3e · 2026-12-07 08:00 (America/Sao_Paulo)')
  assert.deepEqual(calls.user.map((u) => u.content), ['prompt CANARY-7f3e'])
  assert.equal(calls.turn.length, 1)
  assert.deepEqual([calls.turn[0].as, calls.turn[0].route, calls.turn[0].scope], ['user', 'schedule', true])
  assert.equal(calls.turn[0].input.token, OWNER_TOKEN, 'the owner\'s own token')
  assert.equal(calls.turn[0].input.email, RUN.ownerEmail, 'and the owner\'s identity: the usage rows are hers')
  assert.deepEqual(calls.turn[0].input.opts.toolRefs, ['web-search'])
  assert.equal(calls.turn[0].input.opts.lang, 'pt')
  assert.deepEqual([out.status, out.errorCode, out.sessionId, out.messageId, out.turnRunId], ['succeeded', null, '77', '88', 'tr-1'])
  assert.deepEqual(out.toolNames, ['web_search'], 'only the identifiers the server admitted')
  assert.doesNotMatch(JSON.stringify(out), /CANARY-7f3e/, 'D48: no name or prompt in an outcome')
})

test('the tool set is snapshot ∩ owner-enabled ∩ policy: a dropped tool is noted, the run goes on', async () => {
  const { d, calls } = deps({ readSchedule: async () => ({ ...LIVE, tools: ['web_search', 'generate_image'] }), ownerEnabledTools: async () => new Set(['web_search']) })
  const out = await run(d)
  assert.deepEqual(calls.turn[0].input.opts.toolRefs, ['web-search'])
  assert.deepEqual([out.status, out.errorCode, out.dropped], ['succeeded', null, ['generate_image']])
})

test('a data schedule runs only with the owner\'s token: its data tools are admitted for HER, never for the app', async () => {
  const { d, calls } = deps({ readSchedule: async () => ({ ...LIVE, needsUserIdentity: true, tools: ['genie_one'] }) })
  const out = await run(d, { ...RUN, needsUserIdentity: true })
  assert.deepEqual(calls.turn[0].input.opts.toolRefs, ['genie-one'])
  assert.equal(out.status, 'succeeded')
  assert.deepEqual([...new Set(calls.tokens)], [OWNER_TOKEN])
  const none = await executeScheduleRun(RUN, { userToken: '', signal: new AbortController().signal, maxRunCostUsd: 1, timeoutMs: 1000, deps: d })
  assert.deepEqual([none.status, none.errorCode], ['failed', 'no_user_token'], 'no owner token, no run: there is no other credential to fall back to')
})

test('D61: a run never sends the app\'s service principal token to the gateway or to any tool, and the module has no way to get one', async () => {
  const { d, calls } = deps()
  await run(d)
  assert.ok(calls.tokens.length >= 6, 'every dependency was called')
  assert.deepEqual([...new Set(calls.tokens)], [OWNER_TOKEN], 'only the owner\'s token ever reached a dependency, the model call included')
  assert.ok(!calls.tokens.includes(SP_TOKEN))
  // static: the module neither imports the service-principal token nor mentions the app identity in code
  const here = path.dirname(fileURLToPath(import.meta.url))
  const src = fs.readFileSync(path.join(here, 'scheduleRun.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
  for (const bad of ['appServiceToken', 'app_sp', 'spToken', 'getSpPool']) assert.ok(!src.includes(bad), `scheduleRun.ts does not contain ${bad}`)
  // and an agent-style app_sp context would be refused outright by the engine's guard
  const turn = fs.readFileSync(path.join(here, '..', 'turn.ts'), 'utf8')
  assert.match(turn, /currentRunAs\(\) === 'user' && currentRunRoute\(\) === 'schedule'/, 'the headless turn accepts a schedule run only as the owner')
})

test('a schedule paused or disabled between the claim and the run ends cancelled, nothing runs', async () => {
  for (const status of ['paused', 'disabled']) {
    const { d, calls } = deps({ readSchedule: async () => ({ ...LIVE, status }) })
    const out = await run(d)
    assert.deepEqual([out.status, out.errorCode], ['cancelled', 'schedule_inactive'], status)
    assert.equal(calls.session.length + calls.turn.length, 0)
  }
  const { d } = deps({ readSchedule: async () => null })
  assert.deepEqual((await run(d)).errorCode, 'schedule_inactive')
})

test('failure codes: a model the catalog dropped, a read error, a turn error, an aborted turn', async () => {
  assert.equal((await run(deps({ resolveModel: async () => null }).d)).errorCode, 'model_not_allowed')
  assert.equal((await run(deps({ readSchedule: async () => { throw Object.assign(new Error('boom'), { code: '57P01' }) } }).d)).errorCode, 'db_error')
  const err = await run(deps({ runTurn: async () => ({ status: 'error', messageId: null, finishReason: null, stoppedEarly: null, toolNames: [], errorCode: 'sp_permission_denied' }) }).d)
  assert.deepEqual([err.status, err.errorCode], ['failed', 'sp_permission_denied'])
  const ac = new AbortController()
  const aborted = await run(deps({ runTurn: async () => (ac.abort('shutdown'), { status: 'aborted', messageId: '1', finishReason: null, stoppedEarly: null, toolNames: [], errorCode: null }) }).d, RUN, { signal: ac.signal })
  assert.deepEqual([aborted.status, aborted.errorCode], ['cancelled', 'shutdown'])
})

test('the per-run cost cap aborts the turn and the outcome carries the cost', async () => {
  const { d } = deps({
    runTurn: async (input) => {
      const scope = currentUsageScope() as { onCost?: (c: number | null, t: number) => void }
      scope.onCost?.(0.6, 100)
      scope.onCost?.(0.6, 100)
      assert.equal(input.signal.aborted, true, 'the second charge crossed the cap of 1')
      return { status: 'aborted', messageId: '3', finishReason: null, stoppedEarly: null, toolNames: [], errorCode: null }
    },
  })
  const out = await run(d, RUN, { maxRunCostUsd: 1 })
  assert.deepEqual([out.status, out.errorCode, out.costUsd], ['failed', 'cost_cap', 1.2])
})

test('events go through the turn runner: a schedule-route run row, the batched events, then finished with the message id', async () => {
  const log: any[] = []
  const store = {
    createTurnRun: async (_o: string, _t: string, i: any) => (log.push(['create', i.route, i.runAs]), { runId: 'run-1' }),
    appendTurnEvents: async (_o: string, _t: string, runId: string, _i: string, batch: any) => (log.push(['append', runId, batch.seqFrom, batch.seqTo, batch.events.map((e: any) => e.type)]), { cancelRequested: false, leaseHeld: true }),
    touchTurnRun: async () => ({ cancelRequested: false, leaseHeld: true }),
    finishTurnRun: async (_o: string, _t: string, runId: string, _i: string, f: any) => (log.push(['finish', runId, f.status, f.messageId]), true),
    requestCancel: async () => 'not_found' as const,
    readTurnEvents: async () => null,
    recoverExpired: async () => 0,
  }
  const runner = createTurnRunner({ store: store as never, instanceId: 'inst-1', flushMs: 5, log: { info() {}, warn() {} } })
  const res = await persistHeadlessTurn(
    { email: 'ana@test.invalid', token: OWNER_TOKEN, requestId: 'r', sessionId: '77', userText: 'p', opts: {} as never, signal: new AbortController().signal },
    {
      runner,
      turn: async (input) => {
        input.onEvent?.({ type: 'token', text: 'oi' } as never)
        input.onEvent?.({ type: 'done' } as never)
        return { status: 'ok', messageId: '88', finishReason: 'stop', stoppedEarly: null, toolNames: [], errorCode: null }
      },
    }
  )
  assert.equal(res.turnRunId, 'run-1')
  assert.deepEqual(log[0], ['create', 'schedule', 'user'])
  assert.deepEqual(log.filter((l) => l[0] === 'append').flatMap((l) => l[4]), ['run', 'token', 'done'])
  assert.deepEqual(log.at(-1), ['finish', 'run-1', 'succeeded', '88'])
})
