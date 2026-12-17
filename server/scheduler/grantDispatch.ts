// What a claimed due slot does under the offline grant (sched-g-t4, design-schedules-jobs.md §15.3, §15.4 "mint", §15.8): it fires IN PROCESS, as the owner.
//
//   onDispatch(d):  envelope off? -> release the claim (ZERO mints)
//                   mint(owner)   -> a 1 h access token whose `sub` is the owner (server/scheduler/offlineGrant.ts; SCIM `Me` active is checked inside it)
//                   app access    -> the owner may still use the app (T0 Q-h; see `appAccess`)
//                   fire claim    -> ONE owner-side transaction: dispatch claimed -> fired, runs -> running, the prompt of each (server/db/scheduleFire.ts)
//                   runFiredRuns  -> the runs, one chat each, with the minted token; re-minted ONCE if it would expire mid-batch (server/scheduler/fireRuns.ts)
//
// D61: a scheduled turn runs with the USER's token and never the app SP's. There is no SP fallback here: a grant that cannot be minted fails the dispatch and, for
// every permanent reason, pauses the owner's schedules (`paused_system`, the GrantCode as the visible reason) until the user authorizes again. This module names
// neither the SP identity nor the headless turn (server/scheduler/schedule.lint.test.ts), and it takes the grant as a function, so it does not even import it.
//
// Nothing here ever logs a token, a refresh token or a secret: a log line carries a dispatch id and a CODE, never an error's message (which can carry what the
// token endpoint said).
import type { FireClaim } from '../db/scheduleFire.ts'
import type { GrantCode } from '../../shared/schedulesOauth.ts'
import { runFiredRuns } from './fireRuns.ts'
import type { ScheduleRunOutcome, TurnStarter } from './fireRuns.ts'
import { logger } from '../log.ts'

/** What a dispatch needs of the engine's ClaimedDispatch (structural: this module's import closure stays off the database module of the scheduler, see the lint). */
export interface DispatchInput {
  dispatchId: string
  ownerEmail: string
}

/** What `OfflineGrant.mint` answers (server/scheduler/offlineGrant.ts MintResult). */
export type GrantMint = { ok: true; token: string; expiresAt: number } | { ok: false; code: GrantCode; transient: boolean }

/**
 * What each GrantCode does to a due slot. EVERY code is listed (the type makes the compiler refuse a new one that is not): a permanent one fails the dispatch
 * and pauses the owner's schedules; only the token endpoint being down is retried, and it then fails the runs WITHOUT pausing anything.
 * `lease_lost` is transient (another holder was refreshing the grant): it retries like the outage and never pauses.
 * `key_unavailable` (the key ring could not be had) retries too: never the user's fault.
 * `oauth_not_configured` (the integration is gone: `invalid_client`, §15.15.4) is a HOLD, admin-level: the slot is skipped with that code, nothing is counted as a
 * failure and NO user's schedule is paused. (The engine also claims nothing while the integration is missing: `grantClaimGate`; this covers it vanishing in between.)
 */
export const grantDisposition: Record<GrantCode, 'pause' | 'retry' | 'skip'> = {
  not_authorized: 'pause',
  grant_expired: 'pause',
  grant_revoked: 'pause',
  owner_inactive: 'pause',
  app_access_revoked: 'pause',
  grant_identity_mismatch: 'pause',
  grant_scope_invalid: 'pause',
  grant_undecryptable: 'pause',
  oauth_not_configured: 'skip',
  admin_off: 'skip',
  token_endpoint_unavailable: 'retry',
  key_unavailable: 'retry',
  lease_lost: 'retry',
}

/** `SCHEDULES_IDENTITY`: `grant` (the default) or `bridge` (the shipped path, kept until T8). Any other value is the default, never a third identity. */
export function schedulesIdentity(env: Record<string, string | undefined> = process.env): 'grant' | 'bridge' {
  return String(env.SCHEDULES_IDENTITY ?? '').trim().toLowerCase() === 'bridge' ? 'bridge' : 'grant'
}

/**
 * The engine's claim gate (design §15.8): under the grant the engine claims NOTHING while the integration is not configured (no claim, no mint, no pause: the
 * schedules wait, and the tab is disabled by the capability). The bridge path is never gated by it.
 */
export function grantClaimGate(o: { identity: () => 'grant' | 'bridge'; configured: () => boolean }): () => boolean {
  return () => o.identity() === 'bridge' || o.configured()
}

/** The engine's `onDispatch`: the path the flag names, read at dispatch time (so a rollback needs a restart only to change the env). */
export function createScheduleDispatchRouter(o: {
  identity: () => 'grant' | 'bridge'
  bridge: { onDispatch(d: DispatchInput): Promise<void> }
  grant: { onDispatch(d: DispatchInput): Promise<void> }
}): { onDispatch(d: DispatchInput): Promise<void> } {
  return { onDispatch: (d) => (o.identity() === 'bridge' ? o.bridge : o.grant).onDispatch(d) }
}

type Logger = { info(msg: string, f?: Record<string, unknown>): unknown; warn(msg: string, f?: Record<string, unknown>): unknown }

export interface GrantDispatchDeps {
  /** `OfflineGrant.mint`: the only way to a token. One call is one read of the owner's grant row (and, on success, one refresh). */
  mint(ownerEmail: string): Promise<GrantMint>
  /** the admin's switch as this process's engine believes it (no database read) */
  envelopeEnabled(): boolean
  /**
   * The envelope as the DATABASE says it, asked before EVERY mint attempt (production: readEnvelopePersisted). The process's cache can be stale (another replica's OFF is
   * learned only at a later read), so the cache alone never authorizes presenting a user credential. false or a failed read = off. Absent = the cache only (tests).
   */
  envelopeGate?(): Promise<boolean>
  /**
   * Whether the owner may still use the app (T0 Q-h: how the app reads its own ACL is not known yet). Absent = not checked, and the slot is not blocked: the
   * owner's refresh already fails once the platform deactivates them (`owner_inactive`). Throwing fails the dispatch, closed and without pausing.
   */
  appAccess?(ownerEmail: string): Promise<boolean>
  db: {
    /** the fire claim as the owner, from `claimed` (server/db/scheduleFire.ts claimFire { fromClaimed }) */
    fire(ownerEmail: string, token: string, dispatchId: string): Promise<FireClaim>
    /** the dispatch and its runs fail with `code`; pauseOwner also pauses every active schedule of the owner (paused_system, reason = code) in the same transaction */
    failDispatch(dispatchId: string, ownerEmail: string, code: string, o: { pauseOwner: boolean }): Promise<unknown>
    /** releases a claimed dispatch that will not run (the envelope is off): its runs are skipped, never failed */
    skipDispatches(dispatchIds: string[], code?: string): Promise<unknown>
  }
  /** told the minted token once per dispatch (the engine's self-check of the gateway MCP, server/scheduler/offlineGateway.ts: cached 24 h). A failure never fails the slot. */
  selfCheck?(token: string): Promise<unknown>
  startTurn: TurnStarter
  finish: (ownerEmail: string, runId: string, out: ScheduleRunOutcome) => Promise<unknown>
  sleep?: (ms: number) => Promise<void>
  /** waits between the attempts after the token endpoint is down (so 1 + backoff.length mints) */
  backoffMs?: number[]
  log?: Logger
}

const OUTAGE: GrantMint = { ok: false, code: 'token_endpoint_unavailable', transient: true }

export function createGrantDispatcher(o: GrantDispatchDeps): { onDispatch(d: DispatchInput): Promise<void> } {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const backoff = o.backoffMs ?? [5_000, 30_000]
  const log = o.log ?? logger

  async function mintOnce(owner: string, dispatchId: string): Promise<GrantMint> {
    try {
      return await o.mint(owner)
    } catch {
      // never the message
      log.warn('schedule grant dispatch: the mint threw', { dispatch_id: dispatchId, code: 'mint_threw' })
      return OUTAGE
    }
  }

  return {
    async onDispatch(d) {
      /** the envelope NOW: the local cache (a flip this process saw) and the database (a flip another replica committed); a failed read is off */
      const allowed = async (): Promise<boolean> => {
        if (!o.envelopeEnabled()) return false
        if (!o.envelopeGate) return true
        try {
          return (await o.envelopeGate()) === true
        } catch {
          return false
        }
      }
      const release = () => o.db.skipDispatches([d.dispatchId])
      // the envelope off: not one mint, not one more attempt, not a self-check or a run after one (the engine already releases what it claimed while the switch flipped)
      let m: GrantMint = OUTAGE
      for (let attempt = 0; attempt <= backoff.length; attempt++) {
        if (attempt > 0) await sleep(backoff[attempt - 1]!)
        if (!(await allowed())) return void (await release())
        m = await mintOnce(d.ownerEmail, d.dispatchId)
        if (m.ok || grantDisposition[m.code] !== 'retry') break
        log.warn('schedule grant dispatch: the token endpoint is unavailable, will retry', { dispatch_id: d.dispatchId, attempt: attempt + 1 })
      }
      if (!m.ok) {
        const code: GrantCode = m.code in grantDisposition ? m.code : 'not_authorized'
        if (grantDisposition[code] === 'skip') {
          log.warn('schedule grant dispatch: held, the slot is skipped', { dispatch_id: d.dispatchId, code })
          await o.db.skipDispatches([d.dispatchId], code)
          return
        }
        const pause = grantDisposition[code] === 'pause'
        log.warn('schedule grant dispatch: no token for the owner', { dispatch_id: d.dispatchId, code, paused: pause })
        await o.db.failDispatch(d.dispatchId, d.ownerEmail, code, { pauseOwner: pause })
        return
      }
      // switched off while the mint was in flight: the token that came back is dropped, nothing is presented anywhere with it
      if (!(await allowed())) return void (await release())
      if (o.appAccess) {
        let granted = false
        try {
          granted = await o.appAccess(d.ownerEmail)
        } catch {
          log.warn('schedule grant dispatch: the app-access check failed', { dispatch_id: d.dispatchId, code: 'app_access_check_failed' })
          await o.db.failDispatch(d.dispatchId, d.ownerEmail, 'app_access_check_failed', { pauseOwner: false })
          return
        }
        if (!granted) {
          log.warn('schedule grant dispatch: the owner no longer has the app', { dispatch_id: d.dispatchId, code: 'app_access_revoked' })
          await o.db.failDispatch(d.dispatchId, d.ownerEmail, 'app_access_revoked', { pauseOwner: true })
          return
        }
      }
      if (o.selfCheck) {
        try {
          await o.selfCheck(m.token)
        } catch {
          log.warn('schedule grant dispatch: the gateway self-check failed', { dispatch_id: d.dispatchId, code: 'gateway_check_failed' }) // never the message
        }
      }
      const claim = await o.db.fire(d.ownerEmail, m.token, d.dispatchId)
      if (claim.kind !== 'started') return // already fired, expired or gone: nothing to start
      await runFiredRuns({
        ownerEmail: d.ownerEmail,
        token: m.token,
        tokenExpiresAt: m.expiresAt,
        remint: async () => {
          const r = await mintOnce(d.ownerEmail, d.dispatchId)
          return r.ok ? { token: r.token, expiresAt: r.expiresAt } : null
        },
        runs: claim.runs,
        startTurn: o.startTurn,
        finish: o.finish,
      })
    },
  }
}
