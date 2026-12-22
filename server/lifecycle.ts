// RS-7: the one AppKit lifecycle plugin (docs/adr/0001-appkit.md). It owns the setup of every background worker (agent scheduler, scheduled-task
// engine, F5 event hub) and the only SIGTERM shutdown: AppKit >= 0.115 owns SIGTERM and exits as soon as the plugins' shutdown() hooks return
// (10 s per plugin, 15 s in total), so the drain has to run inside this hook. buildApp() (server/app.ts) starts nothing: it only builds routes.
import { Plugin, toPlugin } from '@databricks/appkit'
import { logger } from './log.ts'
import { drainTurns as realDrainTurns } from './domains/chat/turnRunner.ts'
import { eventHub as realEventHub } from './domains/events/hub.ts'
import { startAgentScheduler as realStartAgentScheduler, startScheduleEngine as realStartScheduleEngine } from './domains/schedules/index.ts'
import { schedulesEngineGuard as realSchedulesEngineGuard } from './domains/schedules/engineGuard.ts'
import { readNonProdMarker } from './db/agentScheduler.ts'
import { onScheduleDispatch, scheduleClaimGate, scheduleKeepAlive, scheduleRotation, wireScheduleFire as realWireScheduleFire } from './domains/schedules/fireWiring.ts'
import { noteLegacySchedulesIdentity as realNoteLegacySchedulesIdentity } from './domains/schedules/grantDispatch.ts'

// AppKit gives a plugin's shutdown() 10 s. The turn drain is 7.5 s of stop-and-commit, then the runner force-ends what is left (cancelled, partial
// saved) in at most 1.5 s more, so its worst case is 9 s. Every step runs concurrently and the whole hook has one hard deadline (9.2 s, 0.8 s
// under the budget): a step still pending then (a scheduler stop may wait up to 10 s for in-flight runs) is logged and abandoned, never awaited.
const DRAIN_MS = 7500
const SHUTDOWN_DEADLINE_MS = 9200

type Stoppable = { stop(): Promise<void> } | null | undefined

export interface LifecycleDeps {
  env: NodeJS.ProcessEnv
  startAgentScheduler: () => Stoppable
  noteLegacySchedulesIdentity: () => void
  wireScheduleFire: () => void
  schedulesEngineGuard: () => Promise<{ ok: boolean; reason?: string }>
  startScheduleEngine: () => Stoppable
  eventHub: { start(): void; close(reason: 'shutdown'): Promise<void> }
  drainTurns: (ms: number) => Promise<unknown>
  warn: (msg: string, meta?: Record<string, unknown>) => void
  info?: (msg: string, meta?: Record<string, unknown>) => void
  /** the overall deadline of shutdown() (tests shorten it) */
  deadlineMs?: number
}

const defaultDeps = (): LifecycleDeps => ({
  env: process.env,
  startAgentScheduler: () => realStartAgentScheduler(),
  noteLegacySchedulesIdentity: realNoteLegacySchedulesIdentity,
  wireScheduleFire: realWireScheduleFire,
  // the engine (and with it the keep-alive and the key rotation) starts only inside the deployment of record: a local process sharing the database must never mint
  // against real grants (server/domains/schedules/engineGuard.ts, design §15.19.3)
  schedulesEngineGuard: () => realSchedulesEngineGuard({ nonProd: readNonProdMarker }),
  startScheduleEngine: () => realStartScheduleEngine({ onDispatch: onScheduleDispatch, claimGate: scheduleClaimGate, keepAlive: scheduleKeepAlive, rotation: scheduleRotation }),
  eventHub: realEventHub,
  drainTurns: realDrainTurns,
  warn: (msg, meta) => logger.warn(msg, meta),
  info: (msg, meta) => logger.info(msg, meta),
})

/** The setup/shutdown logic, apart from AppKit so it can be driven with fakes. Setup runs once; shutdown is idempotent. */
export function makeLifecycle(deps: LifecycleDeps = defaultDeps()) {
  let setupDone = false
  let shuttingDown: Promise<void> | null = null
  let agent: Stoppable = null
  let engine: Stoppable = null

  async function setup(): Promise<void> {
    if (setupDone) return
    setupDone = true
    const { env } = deps
    // the test runner (NODE_TEST_CONTEXT) never starts the schedulers: a suite must not claim rows or fire turns
    if (!env.NODE_TEST_CONTEXT) {
      // scheduled agents (off unless AGENTS_ENABLED=1, which also needs the admin's setting): a run cut off by a redeploy is failed as lease_expired by the next tick of any instance and never re-run (ADR-0018)
      agent = deps.startAgentScheduler()
      deps.info?.(agent ? 'lifecycle: agent scheduler started' : 'lifecycle: agent scheduler not started (AGENTS_ENABLED is off)')
      // a leftover SCHEDULES_IDENTITY (the retired rollback switch) is ignored and said so once; it never fails boot
      deps.noteLegacySchedulesIdentity()
      if (env.SCHEDULES_ENABLED === '1') {
        deps.wireScheduleFire()
        void deps
          .schedulesEngineGuard()
          .then((guard) => {
            if (shuttingDown) return // SIGTERM arrived while the guard was reading: no engine starts after shutdown
            if (!guard.ok) return deps.warn('schedule engine: not started', { code: guard.reason })
            engine = deps.startScheduleEngine()
            deps.info?.(engine ? 'lifecycle: schedule engine started' : 'lifecycle: schedule engine not started')
          })
          .catch((e: unknown) => deps.warn('schedule engine: guard failed', { err: e }))
      }
    }
    // F5: arms the poller when someone is already connected; lazy and idempotent
    deps.eventHub.start()
    deps.info?.('lifecycle: event hub armed')
  }

  function shutdown(): Promise<void> {
    shuttingDown ??= (async () => {
      // each step on its own: one failing never skips the others, and the whole hook has one deadline below AppKit's 10 s plugin budget
      const steps: Array<[string, Promise<unknown>]> = [
        ['turn drain', Promise.resolve().then(() => deps.drainTurns(DRAIN_MS))], // every live run is stopped with keep-the-partial and committed
        ['event hub close', Promise.resolve().then(() => deps.eventHub.close('shutdown'))], // every open /api/events stream is told `bye shutdown`
        ['agent scheduler stop', Promise.resolve().then(() => agent?.stop())],
        ['schedule engine stop', Promise.resolve().then(() => engine?.stop())],
      ]
      const pending = new Set(steps.map(([n]) => n))
      const settled = Promise.allSettled(
        steps.map(([name, p]) =>
          p.then(
            () => void pending.delete(name),
            (err: unknown) => {
              pending.delete(name)
              deps.warn('appkit: shutdown step failed', { step: name, err })
            },
          ),
        ),
      )
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<'deadline'>((res) => (timer = setTimeout(() => res('deadline'), deps.deadlineMs ?? SHUTDOWN_DEADLINE_MS)))
      const r = await Promise.race([settled.then(() => 'done' as const), late])
      clearTimeout(timer)
      if (r === 'deadline' && pending.size) deps.warn('appkit: shutdown deadline reached, abandoning unfinished steps', { steps: [...pending] })
    })()
    return shuttingDown
  }

  return { setup, shutdown }
}

const lifecycle = makeLifecycle()

class AiPrismPlugin extends Plugin {
  static manifest = {
    name: 'aiPrism',
    displayName: 'AI Prism lifecycle',
    description: 'Starts the background workers at boot and, on SIGTERM, drains live turns and closes the event streams inside the AppKit shutdown budget',
    resources: { required: [], optional: [] },
  } as never

  async setup() {
    await lifecycle.setup()
  }

  async shutdown() {
    await lifecycle.shutdown()
  }
}

export const aiPrism = toPlugin(AiPrismPlugin as never) as unknown as () => never
