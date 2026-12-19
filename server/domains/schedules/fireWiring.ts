// Wires the schedule engine to the app (sched-g-t4): a due slot is fired in this process with the owner's offline grant, and what the owner's schedule routes need.
// Imported by server/index.js only, so the routes never reach the scheduler's database module or the SP (server/domains/schedules/schedule.lint.test.ts).
import { claimFire } from '../../db/scheduleFire.ts'
import * as owned from '../../db/schedules.ts'
import { failScheduleDispatch, finishScheduleRun, queueManualRun, skipClaimedDispatches, listKeepAliveOwners, readEnvelopePersisted } from '../../db/agentScheduler.ts'
import type { ClaimedDispatch } from '../../db/agentScheduler.ts'
import { schedulesEnvelopeEnabled } from './envelope.ts'
import { tickKeyRotation } from './keyRotationWiring.ts'
import { createGrantDispatcher } from './grantDispatch.ts'
import { sharedOfflineGateway } from './offlineGateway.ts'
import { configFromEnv, sharedOfflineGrant } from './offlineGrant.ts'
import { runFiredRuns, scheduledTurnStarter, setFireDeps } from './fireRuns.ts'
import type { ScheduleRunOutcome } from './fireRuns.ts'
import { logger } from '../../log.ts'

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

/** A claimed dispatch older than this is expired (the fire claim's window: the process died between the claim and the fire). */
export const FIRE_WINDOW_MS = 30 * 60_000

// The offline grant (sched-g-t4, design §15): a claimed slot is fired in this process with the owner's minted token. No Jobs call, no SP.
const grantDispatcher = createGrantDispatcher({
  mint: (owner) => sharedOfflineGrant().mint(owner),
  envelopeEnabled: schedulesEnvelopeEnabled,
  envelopeGate: readEnvelopePersisted,
  db: {
    fire: (owner, token, id) => claimFire(owner, token, id, { windowMs: FIRE_WINDOW_MS, fromClaimed: true }),
    failDispatch: (id, owner, code, o) => failScheduleDispatch(id, owner, code, { pauseOwner: o.pauseOwner }),
    skipDispatches: skipClaimedDispatches,
  },
  selfCheck: (token) => sharedOfflineGateway().check(token),
  startTurn: scheduledTurnStarter,
  finish: finishWithRetry,
})

/** The engine's `claimGate`: no claim while the integration's secrets are missing (the schedules wait, and the tab shows the admin-must-configure state). */
export const scheduleClaimGate = () => configFromEnv() !== null
/** The engine's `keepAlive` (grant path only, §15.15.4): who to ask is the owners with an active schedule; the grant decides whether to mint, and never returns a token. */
export const scheduleKeepAlive = {
  pageSize: 500,
  owners: async (after: string | null) => listKeepAliveOwners(500, after),
  run: async (owner: string) => sharedOfflineGrant().keepAlive(owner),
}
/** The engine's `rotation` (grant path, UC key store): the key ring's self-rotation check, piggybacked on a database wake that happens anyway (D52). */
export const scheduleRotation = { tick: async () => tickKeyRotation() }
/** The engine's `onDispatch`. */
export const onScheduleDispatch = (d: ClaimedDispatch) => grantDispatcher.onDispatch(d)

/** The schedule routes' dependencies. Call once at boot. */
export function wireScheduleFire(): void {
  setFireDeps({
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
      const r = await queueManualRun(owner, scheduleId)
      if (r.kind !== 'queued') return r
      // the same path as a due slot, fired in this process with the owner's grant. The answer does not wait for the run.
      void onScheduleDispatch(r.dispatch).catch((e) => logger.warn('schedule run now: the dispatch ended abnormally', { dispatch_id: r.dispatch.dispatchId, err: e }))
      return { kind: 'queued', runId: r.dispatch.runs[0]!.runId }
    },
  })
}
