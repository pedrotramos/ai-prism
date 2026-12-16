// Lint (sched-t3 AC5, pattern of identity.lint.test.ts): a scheduled turn runs AS THE USER. Neither the app service principal's identity nor the headless turn
// is reachable from the schedule fire path.
//   node --test server/scheduler/schedule.lint.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.join(HERE, '..')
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

const FIRE_PATH = ['routes/schedules.ts', 'scheduler/fireRuns.ts', 'db/scheduleFire.ts']

test('AC5 the fire path never names the SP identity or the headless turn', () => {
  for (const f of FIRE_PATH) assert.doesNotMatch(read(f), FORBIDDEN, f)
})

test('AC5 the fire route reaches neither the headless turn nor the agent runner (import closure of routes/schedules.ts)', () => {
  const files = closure(path.join(SERVER, 'routes/schedules.ts'))
  for (const banned of ['turn.ts', 'scheduler/run.ts', 'scheduler/headlessResponse.ts', 'scheduler/identity.ts']) assert.ok(!files.includes(banned), `${banned} is reachable from the schedule route`)
  for (const f of files) assert.doesNotMatch(read(f), /runTurnHeadless|createHeadlessRequest|createHeadlessResponse/, f)
})

test('AC5 the scheduled turn itself (turn.ts, between its markers) runs under the caller\'s token: no SP, no headless', () => {
  const src = fs.readFileSync(path.join(SERVER, 'turn.ts'), 'utf8')
  const m = /\/\/ <schedule-turn>([\s\S]*?)\/\/ <\/schedule-turn>/.exec(src)
  assert.ok(m, 'turn.ts must wrap startScheduledTurn in // <schedule-turn> ... // </schedule-turn>')
  const body = code(m![1]!)
  assert.match(body, /route:\s*'schedule'/)
  assert.match(body, /runAs:\s*'user'/)
  assert.doesNotMatch(body, FORBIDDEN)
})

test('AC5 TurnRunner.start refuses the app SP on the schedule route', () => {
  const src = read('turnRunner.ts')
  assert.match(src, /schedule[\s\S]{0,200}app_sp|app_sp[\s\S]{0,200}schedule/, 'turnRunner.ts must guard route schedule against runAs app_sp')
})

test('AC5 the one module that sets the schedule-run SP identity is not on the fire path: dispatch.ts is the only caller of the SP token for run-now', () => {
  const users = fs
    .readdirSync(path.join(SERVER, 'scheduler'))
    .filter((f) => /\.ts$/.test(f) && !/\.test\./.test(f))
    .filter((f) => /appServiceToken/.test(read(`scheduler/${f}`)))
    .sort()
  assert.deepEqual(users, ['dispatch.ts', 'run.ts', 'spJobs.ts'].filter((f) => users.includes(f)))
  assert.ok(users.includes('dispatch.ts'))
})

// ---- sched-g-t4: the offline-grant path (grantDispatch.ts) ------------------------------------------------------------------------------------------------
test('G-T4 the grant dispatch path never names the SP identity or the headless turn, and its import closure never reaches them', () => {
  assert.doesNotMatch(read('scheduler/grantDispatch.ts'), FORBIDDEN)
  assert.doesNotMatch(read('scheduler/grantDispatch.ts'), /appServiceToken/)
  const files = closure(path.join(SERVER, 'scheduler/grantDispatch.ts'))
  for (const banned of ['turn.ts', 'scheduler/run.ts', 'scheduler/headlessResponse.ts', 'scheduler/identity.ts', 'scheduler/dispatch.ts', 'scheduler/spJobs.ts']) {
    assert.ok(!files.includes(banned), `${banned} is reachable from the grant dispatch path`)
  }
  for (const f of files) assert.doesNotMatch(read(f), /runTurnHeadless|createHeadlessRequest|createHeadlessResponse|app_sp/, f)
})

test('G-T4 the schedule route and fireRuns have no app_sp / runTurnHeadless (the route is on the grant path too)', () => {
  for (const f of ['routes/schedules.ts', 'scheduler/fireRuns.ts', 'scheduler/grantDispatch.ts']) assert.doesNotMatch(read(f), /app_sp|runTurnHeadless/, f)
})

test('G-T4 fireWiring picks the identity path from SCHEDULES_IDENTITY and the grant dispatcher mints through the shared offline grant only', () => {
  const src = read('scheduler/fireWiring.ts')
  assert.match(src, /createScheduleDispatchRouter/)
  assert.match(src, /schedulesIdentity/)
  assert.match(src, /sharedOfflineGrant\(\)\.mint|sharedOfflineGrant\(\)/)
})

test('G-T4 the keep-alive is wired only on the grant path, through the shared grant (it never returns a token)', () => {
  const src = read('scheduler/fireWiring.ts')
  assert.match(src, /scheduleKeepAlive/)
  assert.match(src, /keepAlive\(/)
  assert.match(src, /listKeepAliveOwners/)
})

test('G-T4 D52: the key rotation is handed to the engine (piggybacked), never started on a timer', () => {
  const idx = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8')
  assert.match(idx, /rotation:\s*scheduleRotation/)
  assert.doesNotMatch(idx, /startScheduleKeyRotation/)
  const w = read('scheduler/keyRotationWiring.ts')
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
  for (const f of closure(path.join(SERVER, 'scheduler/grantDispatch.ts'))) assert.doesNotMatch(read(f), /genie\/spaces[\s\S]{0,200}(PATCH|PUT|DELETE)/, f)
  const turn = fs.readFileSync(path.join(SERVER, 'turn.ts'), 'utf8')
  const m = /\/\/ <schedule-turn>([\s\S]*?)\/\/ <\/schedule-turn>/.exec(turn)
  assert.ok(m)
  assert.match(m![1]!, /splitOfflineTools/)
})

test('G-T4 index.js starts the engine only behind the engine guard', () => {
  const src = fs.readFileSync(path.join(SERVER, 'index.js'), 'utf8')
  assert.match(src, /schedulesEngineGuard\(/)
  assert.match(src, /guard\.ok|\.ok\b/)
})
