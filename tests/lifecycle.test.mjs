// RS-7: one AppKit lifecycle plugin (server/lifecycle.ts) owns the setup and the SIGTERM shutdown of every background worker.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { makeLifecycle, aiPrism } = await import('../server/lifecycle.ts')

function fakes(over = {}) {
  const calls = []
  const deps = {
    env: {},
    startAgentScheduler: () => (calls.push('agent:start'), { stop: async () => void calls.push('agent:stop') }),
    noteLegacySchedulesIdentity: () => void calls.push('note'),
    wireScheduleFire: () => void calls.push('wire'),
    schedulesEngineGuard: async () => ({ ok: true }),
    startScheduleEngine: () => (calls.push('engine:start'), { stop: async () => void calls.push('engine:stop') }),
    eventHub: { start: () => void calls.push('hub:start'), close: async (r) => void calls.push(`hub:close:${r}`) },
    drainTurns: async (ms) => void calls.push(`drain:${ms}`),
    warn: () => {},
    ...over,
  }
  return { deps, calls }
}

void test('aiPrism is the exported AppKit plugin factory', () => {
  assert.equal(typeof aiPrism, 'function')
})

void test('setup starts the agent scheduler, notes the legacy identity and starts the event hub, once', async () => {
  const { deps, calls } = fakes()
  const lc = makeLifecycle(deps)
  await lc.setup()
  await lc.setup()
  assert.deepEqual(calls, ['agent:start', 'note', 'hub:start'])
})

void test('NODE_TEST_CONTEXT keeps the schedulers off (the hub still arms: it is lazy)', async () => {
  const { deps, calls } = fakes({ env: { NODE_TEST_CONTEXT: 'child-v8', SCHEDULES_ENABLED: '1' } })
  const lc = makeLifecycle(deps)
  await lc.setup()
  assert.deepEqual(calls, ['hub:start'])
})

void test('SCHEDULES_ENABLED=1 wires the fire path and starts the engine once the guard passes; shutdown stops everything', async () => {
  const { deps, calls } = fakes({ env: { SCHEDULES_ENABLED: '1' } })
  const lc = makeLifecycle(deps)
  await lc.setup()
  await new Promise((r) => setImmediate(r))
  assert.ok(calls.includes('wire') && calls.includes('engine:start'))
  await lc.shutdown()
  assert.deepEqual(calls.filter((c) => /stop|close|drain/.test(c)).sort(), ['agent:stop', 'drain:8000', 'engine:stop', 'hub:close:shutdown'])
})

void test('a refused engine guard starts no engine', async () => {
  const { deps, calls } = fakes({ env: { SCHEDULES_ENABLED: '1' }, schedulesEngineGuard: async () => ({ ok: false, reason: 'non_prod' }) })
  const lc = makeLifecycle(deps)
  await lc.setup()
  await new Promise((r) => setImmediate(r))
  assert.ok(!calls.includes('engine:start'))
})

void test('shutdown while the engine guard is pending never starts the engine afterwards', async () => {
  let release
  const gate = new Promise((r) => (release = r))
  const { deps, calls } = fakes({ env: { SCHEDULES_ENABLED: '1' }, schedulesEngineGuard: async () => (await gate, { ok: true }) })
  const lc = makeLifecycle(deps)
  await lc.setup()
  await lc.shutdown()
  release()
  await new Promise((r) => setImmediate(r))
  assert.ok(!calls.includes('engine:start'))
})

void test('shutdown is idempotent and a failing drain does not stop the other steps', async () => {
  const { deps, calls } = fakes({ drainTurns: async () => { throw new Error('boom') } })
  const lc = makeLifecycle(deps)
  await lc.setup()
  await Promise.all([lc.shutdown(), lc.shutdown()])
  await lc.shutdown()
  assert.equal(calls.filter((c) => c === 'hub:close:shutdown').length, 1)
  assert.equal(calls.filter((c) => c === 'agent:stop').length, 1)
})

void test('one owner: nothing but lifecycle.ts starts the workers or owns SIGTERM', () => {
  const read = (p) => readFileSync(path.join(ROOT, p), 'utf8')
  const app = read('server/app.ts')
  assert.doesNotMatch(app, /startAgentScheduler|startScheduleEngine|noteLegacySchedulesIdentity|wireScheduleFire|schedulesEngineGuard/)
  const appkit = read('server/appkit.ts')
  assert.doesNotMatch(appkit, /turnDrain|TurnDrainPlugin|drainTurns|eventHub/)
  assert.match(appkit, /aiPrism\(\)/)
})
