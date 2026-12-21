// The single source of every Postgres advisory-lock key the server takes.
//
// Two lock calls that share a key exclude each other: the try-variant returns false for the second caller, so one of
// them silently skips its work while the other holds the lock (the share sweep once shared 0x41505234 with the agent
// scheduler claim). So a key is declared here and nowhere else, and server/retentionLockKeys.test.ts checks that
//   - every key below is distinct (compared as a bigint), and
//   - no other file in server/ calls an advisory-lock function with anything but a key imported from this file
//     (no literal, local const or arithmetic); the hash-derived keys come from the helpers at the bottom.
// To add a lock: add a constant here (next free "APR<n>" value), add it to LOCK_KEYS, import it where it is taken.
//
// Fixed keys are 0x415052 ("APR") + a digit. They only have to be the same everywhere and unlikely to collide with
// another app's lock in the same database.

/** Migration runners: every runner of the app polls this one, session level (server/db/migrate.ts). 0x41505231 = "APR1". */
export const MIGRATION_LOCK_KEY = 0x41505231
/** The daily retention sweep, transaction level (server/retention.ts). "APR2". */
export const RETENTION_LOCK_KEY = 0x41505232
/** The ephemeral-chat rule of the sweep: hourly, independent of the daily stamp (server/retention.ts). "APR3". */
export const EPHEMERAL_LOCK_KEY = 0x41505233
/** The agent scheduler's claim tick, transaction level (server/db/agentScheduler.ts). "APR4". */
export const AGENT_SCHEDULER_LOCK_KEY = 0x41505234
/** The ended-share sweep, transaction level (server/retention.ts). "APR5"; it used to share APR4 with the scheduler. */
export const SHARE_SWEEP_LOCK_KEY = 0x41505235
/** The lazy maintenance claim: the hourly stamp is read and moved under it, so N replicas start one round (server/maintenance.ts). "APR6". */
export const MAINTENANCE_LOCK_KEY = 0x41505236
/** The turn-run sweep: recovers expired runs, deletes ended runs' events after 1 h and the runs after 30 days (server/retention.ts). "APR7". */
export const TURN_SWEEP_LOCK_KEY = 0x41505237
/** The scheduled-task claim tick (schedules, dispatches), transaction level (server/db/agentScheduler.ts claimScheduleDispatches). "APR8"; apart from APR4 so a schedule claim never makes an agent claim answer `locked`. */
export const SCHEDULE_CLAIM_LOCK_KEY = 0x41505238
/** The token key ring's rotation leader (create k1 / k(N+1), retire, rotate now), transaction level (server/db/agentScheduler.ts withKeyRotationLeader). "APR9". */
export const SCHEDULE_KEY_ROTATION_LOCK_KEY = 0x41505239
/** The user-events retention sweep (server/db/userEvents.ts sweepUserEvents). "APRJ" (0x4A, not a digit: the digits are taken). */
export const USER_EVENTS_SWEEP_LOCK_KEY = 0x4150524a
/** The deploy's first-admin audit seed, transaction level (server/audit.ts recordBootstrapAdminSeeds). 'AIPR' + W2-17. */
export const BOOTSTRAP_AUDIT_LOCK_KEY = 0x41495052_0817

/** Every fixed key, for the distinctness check. A key declared above and missing here fails the registry test. */
export const LOCK_KEYS = {
  MIGRATION_LOCK_KEY,
  RETENTION_LOCK_KEY,
  EPHEMERAL_LOCK_KEY,
  AGENT_SCHEDULER_LOCK_KEY,
  SHARE_SWEEP_LOCK_KEY,
  MAINTENANCE_LOCK_KEY,
  TURN_SWEEP_LOCK_KEY,
  SCHEDULE_CLAIM_LOCK_KEY,
  SCHEDULE_KEY_ROTATION_LOCK_KEY,
  USER_EVENTS_SWEEP_LOCK_KEY,
  BOOTSTRAP_AUDIT_LOCK_KEY,
} as const

// ---- hash-derived keys --------------------------------------------------------------------------------------------
// The lock key is hashtextextended(<name>, 0) of a name built here, passed as the query's only parameter. Names live
// in their own namespaces by prefix, so two of them can only meet by a 64-bit hash collision.

/** Serialises removing a model override: the "an org keeps a chat model" guard runs under it (server/db.ts guardLastModel). */
export const MODEL_CATALOG_REMOVE_LOCK_NAME = 'ai_prism.model_catalog_overrides.remove'

/** Per-owner lock of starting a turn run: the live-run cap is counted and the run inserted as one step per owner (server/db/turnRuns.ts createTurnRunTx). */
export function turnAdmissionLockName(ownerEmail: string): string {
  return `turn_runs:${ownerEmail}`
}

/** Per-owner lock of creating an agent: the limit count and the insert are one step per owner (server/db/agents.ts createAgent). */
export function agentsLockName(ownerEmail: string): string {
  return `agents:${ownerEmail}`
}

/** Per-owner lock of creating or duplicating a Studio agent: the 25-agent cap is counted and the row inserted as one step per owner (server/db/studioAgentsApi.ts). */
export function studioAgentsLockName(ownerEmail: string): string {
  return `studio_agents:${ownerEmail}`
}

/** Per-owner lock of creating a schedule: the envelope's max-per-user count and the insert are one step per owner (server/db/schedulesAdmin.ts assertWithinEnvelope). */
export function schedulesLockName(ownerEmail: string): string {
  return `schedules:${ownerEmail}`
}

/**
 * The envelope switch against the claim: writeScheduleEnvelope takes it exclusively when it changes `schedules_enabled`, the schedule claim takes it too
 * (server/db/agentScheduler.ts claimScheduleDispatches), so an off commit and a claim never interleave (design 5.5, the global stop).
 */
export function schedulesEnvelopeLockName(): string {
  return 'schedules_envelope'
}

/** Per-owner lock of a mint of the offline grant: the single-use refresh token is read, spent and replaced as one step per owner, across replicas (server/db/pool.ts holdScheduleGrantLock). */
export function scheduleGrantLockName(ownerEmail: string): string {
  return `schedule_grant:${ownerEmail}`
}

/** Per-owner lock of an authorization callback (gate, state consumption, code exchange, save): one callback per owner at a time across replicas, and a second one is refused, never queued. Apart from the mint's lock so a refresh in flight never refuses a callback. */
export function scheduleGrantCallbackLockName(ownerEmail: string): string {
  return `schedule_grant_callback:${ownerEmail}`
}
