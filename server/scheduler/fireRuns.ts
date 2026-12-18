// What a fire starts (sched-t3, design-schedules-jobs.md 5.4, 14.1): the dispatch's runs, ONE CHAT EACH, one after another, as the user.
//
// The fire request's OBO token (valid 1 h) is what every turn of the batch uses, so the runs are sequential (a batch is at most 5 runs, about 6 turns fit in
// the token's life at the 10 minute TURN_MAX_MS ceiling). They queue under TURN_MAX_ACTIVE_PER_USER: at the cap a run WAITS for a slot (the user may be
// chatting) instead of failing. When the token is about to run out the rest fail as token_expired, never run with a dead token.
//
// The offline grant (sched-g-t4) passes `tokenExpiresAt` (what the mint returned) and `remint`: a run starts only if the token outlives a whole turn
// (TURN_MARGIN_MS), otherwise the owner's token is minted ONCE more for the batch; a second shortfall, or a failed mint, fails the rest as token_expired.
//
// This module knows nothing of the app service principal or the headless turn (server/scheduler/schedule.lint.test.ts): the turn is started through the
// starter that server/turn.ts registers, which runs it with the caller's own token.
import type { FiredRun } from '../db/scheduleFire.ts'
import type { FireClaim } from '../db/scheduleFire.ts'
import type { DegradedTracker } from './degraded.ts'
import { logger } from '../log.ts'

/** What a run is finished with (the shape of server/db/agentScheduler.ts ScheduleRunOutcome, which this path does not import). */
export interface ScheduleRunOutcome {
  status: 'succeeded' | 'failed' | 'skipped'
  errorCode: string | null
  sessionId?: string | null
  turnRunId?: string | null
  costUsd?: number | null
  unpriced?: boolean
}

export interface TurnResult {
  status: 'succeeded' | 'failed' | 'cancelled'
  errorCode: string | null
  sessionId: string | null
  turnRunId: string | null
  costUsd: number | null
  unpriced: boolean
}
export interface StartedTurn {
  runId: string
  /** settles once the turn has ended and its run is stored; never rejects */
  done: Promise<TurnResult>
}
export type TurnStarter = (i: { ownerEmail: string; token: string; run: FiredRun }) => Promise<StartedTurn>

export const TOKEN_TTL_MS = 50 * 60_000
/** a turn lasts at most this long (TURN_MAX_MS, 10 min): a token with less left than this is renewed before the run starts */
export const TURN_MARGIN_MS = 10 * 60_000
const LIMIT_WAIT_MS = 5_000
const LIMIT_MAX_WAIT_MS = 10 * 60_000

export interface RunFiredOptions {
  ownerEmail: string
  token: string
  runs: FiredRun[]
  startTurn: TurnStarter
  finish: (ownerEmail: string, runId: string, out: ScheduleRunOutcome) => Promise<unknown>
  wait?: (ms: number) => Promise<void>
  now?: () => number
  tokenTtlMs?: number
  /** the instant (ms) the token stops working, when known (the offline grant's mint). Without it the fixed `tokenTtlMs` window from the start applies. */
  tokenExpiresAt?: number
  /** a fresh token for the same owner (one more mint), or null when none can be had. Called at most once per batch. */
  remint?: () => Promise<{ token: string; expiresAt: number } | null>
}

const failed = (errorCode: string): ScheduleRunOutcome => ({ status: 'failed', errorCode })

export async function runFiredRuns(o: RunFiredOptions): Promise<void> {
  const wait = o.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = o.now ?? (() => Date.now())
  const ttl = o.tokenTtlMs ?? TOKEN_TTL_MS
  const t0 = now()
  let token = o.token
  let expiresAt = o.tokenExpiresAt ?? null
  let reminted = false
  const expired = () => (expiresAt !== null ? expiresAt - now() < TURN_MARGIN_MS : now() - t0 >= ttl)
  for (const run of o.runs) {
    let out: ScheduleRunOutcome
    try {
      if (expired() && o.remint && !reminted) {
        reminted = true
        // never the message: a mint's failure can carry what the token endpoint said
        const fresh = await o.remint().catch(() => null)
        if (fresh) {
          token = fresh.token
          expiresAt = fresh.expiresAt
        }
      }
      if (expired()) {
        out = failed('token_expired')
      } else {
        let started: StartedTurn | null = null
        let waited = 0
        for (;;) {
          try {
            started = await o.startTurn({ ownerEmail: o.ownerEmail, token, run })
            break
          } catch (e) {
            if ((e as { code?: string })?.code === 'turn_limit' && waited < LIMIT_MAX_WAIT_MS) {
              await wait(LIMIT_WAIT_MS)
              waited += LIMIT_WAIT_MS
              continue
            }
            throw e
          }
        }
        const r = await started.done
        out = {
          status: r.status === 'succeeded' ? 'succeeded' : 'failed',
          errorCode: r.status === 'succeeded' ? null : (r.errorCode ?? (r.status === 'cancelled' ? 'cancelled' : 'turn_failed')),
          sessionId: r.sessionId,
          turnRunId: r.turnRunId,
          costUsd: r.costUsd,
          unpriced: r.unpriced,
        }
      }
    } catch (e) {
      // a code, never the message (it can carry the prompt or a tool's text)
      const code = (e as { code?: string })?.code
      logger.warn('schedule fire: a run could not start', { run_id: run.runId, code })
      out = failed(code === 'turn_limit' ? 'turn_limit' : 'turn_start_failed')
    }
    try {
      await o.finish(o.ownerEmail, run.runId, out)
    } catch (e) {
      logger.warn('schedule fire: could not record a run outcome (the stale watchdog fails it)', { run_id: run.runId, err: e })
    }
  }
}

// ---- the registry server/turn.ts fills (so this path never imports the turn engine) ----
let starter: TurnStarter | null = null
export function registerScheduledTurnStarter(fn: TurnStarter): void {
  starter = fn
}
export const scheduledTurnStarter: TurnStarter = (i) => {
  if (!starter) return Promise.reject(Object.assign(new Error('no_turn_starter'), { code: 'no_turn_starter' }))
  return starter(i)
}

/** The answer of "Executar agora" (server/db/agentScheduler.ts queueManualRun, with the dispatch handed on to the dispatcher). */
export type RunNowResult =
  | { kind: 'queued'; runId: string }
  | { kind: 'not_found' }
  | { kind: 'admin_paused' }
  | { kind: 'not_runnable' }
  | { kind: 'not_activated' }
  | { kind: 'run_pending' }
  | { kind: 'schedules_off' }

/** What POST /api/schedules/fire needs, filled once by server/scheduler/fireWiring.ts (the route imports no database module of the scheduler). */
import type { ScheduleService } from './scheduleService.ts'
export interface FireDeps {
  claim: (ownerEmail: string, token: string, dispatchId: string) => Promise<FireClaim>
  start: (a: { ownerEmail: string; token: string; runs: FiredRun[] }) => void
  watchdog: { fired(dispatchId: string): void }
  degraded: Pick<DegradedTracker, 'recordSuccess'>
  /** "Executar agora" (sched-t5): queues one manual run for the owner and hands its dispatch to the dispatcher */
  /** the owner's CRUD of "Meus agendamentos" (server/db/schedules.ts) */
  svc?: ScheduleService
  runNow?: (ownerEmail: string, scheduleId: string) => Promise<RunNowResult>
  /** the owner's own grant view (OfflineGrant.state), for the resume rule (sched-resume-grant); wired here so the schedule routes never import the grant module (schedule.lint) */
  grantState?: (ownerEmail: string) => Promise<import('../../shared/schedulesOauth.ts').GrantView>
}
let wiring: FireDeps | null = null
export function setFireDeps(d: FireDeps | null): void {
  wiring = d
}
export const getFireDeps = (): FireDeps | null => wiring
