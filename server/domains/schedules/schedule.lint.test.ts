// Lint (sched-t3 AC5, pattern of identity.lint.test.ts): a scheduled turn runs AS THE USER. Neither the app service principal's identity nor the headless turn
// is reachable from the schedule fire path.
//   node --test server/domains/schedules/schedule.lint.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.join(HERE, '..', '..')
const rel = (f: string) => path.relative(SERVER, f).split(path.sep).join('/')
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
}
const read = (r: string) => code(fs.readFileSync(path.join(SERVER, r), 'utf8'))

// what a user-run schedule turn may never touch
const FORBIDDEN = /app_sp|runTurnHeadless|appServiceToken|createHeadlessRequest|createHeadlessResponse|withRunIdentity/

/** the relative `.ts` imports of a file */
function importsOf(file: string): string[] {
  const src = code(fs.readFileSync(file, 'utf8'))
  const out: string[] = []
  for (const m of src.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const p = path.resolve(path.dirname(file), m[1]!)
    for (const cand of [p, `${p}.ts`, p.replace(/\.js$/, '.ts')]) if (fs.existsSync(cand) && fs.statSync(cand).isFile()) out.push(cand)
  }
  return out
}
function closure(entry: string): string[] {
  const seen = new Set<string>()
  const todo = [entry]
  while (todo.length) {
    const f = todo.pop()!
    if (seen.has(f)) continue
    seen.add(f)
    todo.push(...importsOf(f))
  }
  return [...seen].map(rel).sort()
}

const FIRE_PATH = ['domains/schedules/routes/schedules.ts', 'domains/schedules/fireRuns.ts', 'db/scheduleFire.ts']

test('AC5 the fire path never names the SP identity or the headless turn', () => {
  for (const f of FIRE_PATH) assert.doesNotMatch(read(f), FORBIDDEN, f)
})

test('AC5 the fire route reaches neither the headless turn nor the agent runner (import closure of routes/schedules.ts)', () => {
  const files = closure(path.join(SERVER, 'domains/schedules/routes/schedules.ts'))
  for (const banned of ['domains/chat/turn.ts', 'domains/schedules/run.ts', 'domains/schedules/headlessResponse.ts', 'domains/schedules/identity.ts']) assert.ok(!files.includes(banned), `${banned} is reachable from the schedule route`)
  assert.deepEqual(files.filter((f) => f.startsWith('domains/chat/turn/')), [], 'no module of the split turn is reachable from the schedule route')
  for (const f of files) assert.doesNotMatch(read(f), /runTurnHeadless|createHeadlessRequest|createHeadlessResponse/, f)
})

test('AC5 the scheduled turn itself (turn/scheduled.ts, between its markers) runs under the caller\'s token: no SP, no headless', () => {
  const src = fs.readFileSync(path.join(SERVER, 'domains/chat/turn/scheduled.ts'), 'utf8')
  const m = /\/\/ <schedule-turn>([\s\S]*?)\/\/ <\/schedule-turn>/.exec(src)
  assert.ok(m, 'turn/scheduled.ts must wrap startScheduledTurn in // <schedule-turn> ... // </schedule-turn>')
  const body = code(m![1]!)
  assert.match(body, /route:\s*'schedule'/)
  assert.match(body, /runAs:\s*'user'/)
  assert.doesNotMatch(body, FORBIDDEN)
})

test('AC5 TurnRunner.start refuses the app SP on the schedule route', () => {
  const src = read('domains/chat/turnRunner.ts')
  assert.match(src, /schedule[\s\S]{0,200}app_sp|app_sp[\s\S]{0,200}schedule/, 'turnRunner.ts must guard route schedule against runAs app_sp')
})

test('AC5 TurnRunner.start refuses a schedule turn that does not run as the user (runtime, before any run or store access)', async () => {
  const { createTurnRunner } = await import('../chat/turnRunner.ts')
  const touched: string[] = []
  // a store that records any access: the refusal must come before the run is created
  const store = new Proxy({}, { get: (_t, k) => () => { touched.push(String(k)); throw new Error(`store.${String(k)} touched`) } }) as unknown as NonNullable<Parameters<typeof createTurnRunner>[0]>['store']
  const runner = createTurnRunner({ store })
  let ran = 0
  for (const runAs of ['app_sp', undefined, 'USER', 'sp'] as const) {
    await assert.rejects(
      () => runner.start({ ownerEmail: 'a@test.invalid', token: 't', sessionId: '1', route: 'schedule', runAs: runAs as unknown as 'user' }, async () => { ran++ }),
      /a scheduled turn runs only as the user/,
      `runAs=${String(runAs)} must be refused`,
    )
  }
  assert.equal(ran, 0, 'the body never ran')
  assert.deepEqual(touched, [], 'the store was never touched')
})

test('AC5 (C-09) no scheduler module holds the app SP token, run.ts included (the agent runner runs as its owner through the offline grant)', () => {
  const users = fs
    .readdirSync(path.join(SERVER, 'domains', 'schedules'))
    .filter((f) => /\.ts$/.test(f) && !/\.test\./.test(f))
    .filter((f) => /appServiceToken/.test(read(`domains/schedules/${f}`)))
    .sort()
  assert.deepEqual(users, [])
})

test('C-09 run.ts never names the SP identity: no appServiceToken, no app_sp, no spToken; it mints the owner through the offline grant', () => {
  const src = code(read('domains/schedules/run.ts'))
  assert.doesNotMatch(src, /appServiceToken|app_sp|spToken/)
  assert.match(src, /runAs:\s*'user'/)
  assert.match(src, /mintOwner/)
  assert.match(src, /sharedOfflineGrant\(\)\.mint/)
})

// ---- sched-g-t4: the offline-grant path (grantDispatch.ts) ------------------------------------------------------------------------------------------------
test('G-T4 the grant dispatch path never names the SP identity or the headless turn, and its import closure never reaches them', () => {
  assert.doesNotMatch(read('domains/schedules/grantDispatch.ts'), FORBIDDEN)
  assert.doesNotMatch(read('domains/schedules/grantDispatch.ts'), /appServiceToken/)
  const files = closure(path.join(SERVER, 'domains/schedules/grantDispatch.ts'))
  for (const banned of ['domains/chat/turn.ts', 'domains/schedules/run.ts', 'domains/schedules/headlessResponse.ts', 'domains/schedules/identity.ts']) {
    assert.ok(!files.includes(banned), `${banned} is reachable from the grant dispatch path`)
  }
  for (const f of files) assert.doesNotMatch(read(f), /runTurnHeadless|createHeadlessRequest|createHeadlessResponse|app_sp/, f)
})

test('G-T4 the schedule route and fireRuns have no app_sp / runTurnHeadless (the route is on the grant path too)', () => {
  for (const f of ['domains/schedules/routes/schedules.ts', 'domains/schedules/fireRuns.ts', 'domains/schedules/grantDispatch.ts']) assert.doesNotMatch(read(f), /app_sp|runTurnHeadless/, f)
})

test('G-T4 fireWiring dispatches through the grant only (no identity switch) and mints through the shared offline grant', () => {
  const src = read('domains/schedules/fireWiring.ts')
  assert.match(src, /createGrantDispatcher/)
  assert.doesNotMatch(src, /schedulesIdentity|createScheduleDispatchRouter/)
  assert.match(src, /sharedOfflineGrant\(\)\.mint|sharedOfflineGrant\(\)/)
})

test('G-T4 the keep-alive is wired only on the grant path, through the shared grant (it never returns a token)', () => {
  const src = read('domains/schedules/fireWiring.ts')
  assert.match(src, /scheduleKeepAlive/)
  assert.match(src, /keepAlive\(/)
  assert.match(src, /listKeepAliveOwners/)
})

test('G-T4 D52: the key rotation is handed to the engine (piggybacked), never started on a timer', () => {
  const idx = fs.readFileSync(path.join(SERVER, 'lifecycle.ts'), 'utf8') // RS-7: the engine is started by the aiPrism plugin
  assert.match(idx, /rotation:\s*scheduleRotation/)
  assert.doesNotMatch(idx, /startScheduleKeyRotation/)
  const w = read('domains/schedules/keyRotationWiring.ts')
  assert.doesNotMatch(w, /\.start\(|setInterval|setTimeout/)
})

// ---- sched-g-t4: the Genie client on the schedule route reads and asks, it never writes a space (§15.18 incident, §15.19.4) ---------------------------------
function serverFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') serverFiles(p, out)
    } else if (/\.(ts|js|mjs)$/.test(e.name) && !/\.test\./.test(e.name) && !/\.qa\./.test(e.name)) out.push(p)
  }
  return out
}

test('G-T4 no server code calls PATCH, PUT or DELETE on /api/2.0/genie/spaces: the app only lists, reads, starts a conversation and asks', () => {
  let seen = 0
  for (const f of serverFiles(SERVER)) {
    const src = code(fs.readFileSync(f, 'utf8'))
    for (const m of src.matchAll(/genie\/spaces/g)) {
      seen++
      const window = src.slice(Math.max(0, m.index! - 200), m.index! + 400)
      assert.doesNotMatch(window, /method:\s*['"`](PATCH|PUT|DELETE)['"`]/i, `${rel(f)} writes to a Genie space`)
    }
  }
  assert.ok(seen >= 3, 'the lint saw the Genie client')
})

test('G-T4 the schedule route (grant dispatch path) reaches no Genie-space writer, and offline-tool admission is by shared/schedulesOffline.ts', () => {
  for (const f of closure(path.join(SERVER, 'domains/schedules/grantDispatch.ts'))) assert.doesNotMatch(read(f), /genie\/spaces[\s\S]{0,200}(PATCH|PUT|DELETE)/, f)
  const turn = fs.readFileSync(path.join(SERVER, 'domains/chat/turn/scheduled.ts'), 'utf8')
  const m = /\/\/ <schedule-turn>([\s\S]*?)\/\/ <\/schedule-turn>/.exec(turn)
  assert.ok(m)
  assert.match(m![1]!, /splitOfflineTools/)
})

test('G-T4 lifecycle.ts starts the engine only behind the engine guard', () => {
  const src = fs.readFileSync(path.join(SERVER, 'lifecycle.ts'), 'utf8')
  assert.match(src, /schedulesEngineGuard\(/)
  assert.match(src, /guard\.ok|\.ok\b/)
})
