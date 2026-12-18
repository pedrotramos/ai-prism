// Wires the schedule engine to the app (sched-t3): the dispatcher (run-now as the SP), the watchdog, and what a fire starts. Imported by server/index.js only,
// so the fire route itself never reaches the scheduler's database module or the SP (server/scheduler/schedule.lint.test.ts).
import { claimFire } from '../db/scheduleFire.ts'
import * as owned from '../db/schedules.ts'
import { failScheduleDispatch, finishScheduleRun, markDispatching, queueManualRun, recordJobRun, skipClaimedDispatches, listKeepAliveOwners, readEnvelopePersisted } from '../db/agentScheduler.ts'
import type { ClaimedDispatch } from '../db/agentScheduler.ts'
import { createDispatcher, createWatchdog, defaultSpRunner, WATCHDOG_MS } from './dispatch.ts'
import { schedulesDegraded } from './degraded.ts'
import { schedulesEnvelopeEnabled } from './envelope.ts'
import { tickKeyRotation } from './keyRotationWiring.ts'
import { createGrantDispatcher, createScheduleDispatchRouter, grantClaimGate, schedulesIdentity } from './grantDispatch.ts'
import { sharedOfflineGateway } from './offlineGateway.ts'
import { configFromEnv, sharedOfflineGrant } from './offlineGrant.ts'
import { runFiredRuns, scheduledTurnStarter, setFireDeps } from './fireRuns.ts'
import type { ScheduleRunOutcome } from './fireRuns.ts'
import { logger } from '../log.ts'

async function finishWithRetry(ownerEmail: string, runId: string, out: ScheduleRunOutcome): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await finishScheduleRun(ownerEmail, runId, out)
    } catch (e) {
      if (attempt >= 3) throw e
      await new Promise((r) => setTimeout(r, 50 * attempt))
    }
  }
}

export const scheduleWatchdog = createWatchdog({
  runner: { getRun: (id) => defaultSpRunner().getRun(id) },
  db: { failUnfired: (id, owner, code) => failScheduleDispatch(id, owner, code, { onlyUnfired: true, pauseOwner: code === 'owner_inactive' }) },
  degraded: schedulesDegraded,
  ms: WATCHDOG_MS,
})

const dispatcher = createDispatcher({
  runner: { runNow: (j, d) => defaultSpRunner().runNow(j, d), getRun: (id) => defaultSpRunner().getRun(id) },
  db: {
    markDispatching: (d: ClaimedDispatch) => markDispatching(d.dispatchId, d.ownerEmail),
    recordJobRun,
    failDispatch: (id, owner, code, o) => failScheduleDispatch(id, owner, code, { pauseOwner: o.pauseOwner }),
  },
  watchdog: scheduleWatchdog,
})

// The offline grant (sched-g-t4, design §15): a claimed slot is fired in this process with the owner's minted token. No Jobs call, no bridge, no SP.
const grantDispatcher = createGrantDispatcher({
  mint: (owner) => sharedOfflineGrant().mint(owner),
  envelopeEnabled: schedulesEnvelopeEnabled,
  envelopeGate: readEnvelopePersisted,
  db: {
    fire: (owner, token, id) => claimFire(owner, token, id, { windowMs: WATCHDOG_MS, fromClaimed: true }),
    failDispatch: (id, owner, code, o) => failScheduleDispatch(id, owner, code, { pauseOwner: o.pauseOwner }),
    skipDispatches: skipClaimedDispatches,
  },
  selfCheck: (token) => sharedOfflineGateway().check(token),
  startTurn: scheduledTurnStarter,
  finish: finishWithRetry,
})

/** The engine's `onDispatch`: the grant path by default, the bridge's run-now while `SCHEDULES_IDENTITY=bridge` (the rollback until T8). */
/** The engine's `claimGate`: under the grant, no claim while the integration's secrets are missing. */
export const scheduleClaimGate = grantClaimGate({ identity: () => schedulesIdentity(), configured: () => configFromEnv() !== null })
/** The engine's `keepAlive` (grant path only, §15.15.4): who to ask is the owners with an active schedule; the grant decides whether to mint, and never returns a token. */
export const scheduleKeepAlive = {
  pageSize: 500,
  owners: async (after: string | null) => (schedulesIdentity() === 'bridge' ? [] : listKeepAliveOwners(500, after)),
  run: async (owner: string) => sharedOfflineGrant().keepAlive(owner),
}
/** The engine's `rotation` (grant path, UC key store): the key ring's self-rotation check, piggybacked on a database wake that happens anyway (D52). */
export const scheduleRotation = { tick: async () => tickKeyRotation() }
const router = createScheduleDispatchRouter({ identity: () => schedulesIdentity(), bridge: dispatcher, grant: grantDispatcher })
export const onScheduleDispatch = (d: ClaimedDispatch) => router.onDispatch(d)

/** The fire route's dependencies. Call once at boot. */
export function wireScheduleFire(): void {
  setFireDeps({
    claim: (owner, token, id) => claimFire(owner, token, id, { windowMs: WATCHDOG_MS }),
    start: (a) => {
      void runFiredRuns({ ownerEmail: a.ownerEmail, token: a.token, runs: a.runs, startTurn: scheduledTurnStarter, finish: finishWithRetry }).catch((e) =>
        logger.warn('schedule fire: a batch ended abnormally', { err: e })
      )
    },
    watchdog: scheduleWatchdog,
    degraded: schedulesDegraded,
    grantState: (owner) => sharedOfflineGrant().state(owner),
    svc: {
      list: owned.listScheduleViews,
      update: owned.updateSchedule,
      setPaused: owned.setSchedulePaused,
      remove: owned.deleteSchedule,
      runs: owned.listScheduleRuns,
      markOpened: owned.markRunOpened,
      unread: owned.unreadRunSessions,
    },
    runNow: async (owner, scheduleId) => {
      const r = await queueManualRun(owner, scheduleId, { requireBridge: schedulesIdentity() === 'bridge' })
      if (r.kind !== 'queued') return r
      // the same path as a due slot: marked dispatched, run-now as the SP, the watchdog armed. The answer does not wait for the 2 min of setup.
      void onScheduleDispatch(r.dispatch).catch((e) => logger.warn('schedule run now: the dispatch ended abnormally', { dispatch_id: r.dispatch.dispatchId, err: e }))
      return { kind: 'queued', runId: r.dispatch.runs[0]!.runId }
    },
  })
}
