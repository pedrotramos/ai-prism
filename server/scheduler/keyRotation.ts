// The token key ring rotates itself (sched-g-t1, design-schedules-jobs.md §15.15.4): nobody rotates a key, ever. THE DATABASE IS THE FENCE (r4): the state of a key is
// its row in schedule_token_keys (migration 0056), a key is live while retired_at IS NULL, and every seal is checked against that row in the sealing transaction
// (aip_token_key_fence, FOR SHARE). Nothing here relies on a clock, a cache TTL or a create_time for SAFETY.
//
// One replica at a time leads (pg_try_advisory_xact_lock, APR9: server/db/agentScheduler.ts withKeyRotationLeader). Each tick the leader
//   1. creates k1 when the schema holds no key, and records its row (a replica that loses the race gets 409 "exists" and moves on: still one secret);
//   2. creates k(N+1) when the newest key is older than 90 days (or on "rotate now", for an incident: the same path) and records its row: from then on it is the primary;
//   3. retires kN, in this order:
//        a. CLOSE THE FENCE: retired_at. It waits for every seal in flight (they hold the row), and after it no seal passes. If it cannot get the row in time: busy,
//           nothing else happens this tick. (Waiting 30 min after the successor's row exists first is only an optimisation: replicas converge, no seal is redone.)
//        b. look for carriers (the active grants still sealed with kN): they keep decrypting with kN, which stays in UC. 97 days after the successor they are marked
//           invalid(grant_expired) (every mint rewrites the row under the live primary, so a row still on kN went that long without one);
//        c. only when no carrier remains (asked again after the expiry), delete the UC secret.
// A UC failure is a result code, never a throw: the old key keeps working, and the next tick tries again. The leader never logs a key and never returns one.
import { randomBytes } from 'node:crypto'

import { UcSecretsError } from '../ucSecrets.ts'
import type { UcSecretsApi } from '../ucSecrets.ts'
import { keyNumber, keySecretName, parseKeySecretName } from '../tokenKeyStore.ts'
import { logger } from '../log.ts'

const MIN = 60_000
const DAY = 24 * 60 * MIN
/** The primary is rotated when it is older than this. */
export const ROTATE_AFTER_MS = 90 * DAY
/** kN is retired this long after k(N+1) was created, whoever still carries it. */
export const RETIRE_AFTER_MS = 97 * DAY
/** The fence of kN closes once k(N+1) is this old. An OPTIMISATION (replicas converge on the new key, so fewer seals are redone): safety is the fence, not this age. */
export const RETIRE_MIN_SUCCESSOR_AGE_MS = 30 * MIN
/** `expire_time` of a created secret: informational only (F9); the rotation is what retires keys. */
export const KEY_EXPIRE_AFTER_MS = 180 * DAY
/** How often the leader loop ticks. */
export const KEY_ROTATION_INTERVAL_MS = 60 * MIN
export const MAX_KEY_NUMBER = 999
export const KEY_COMMENT = 'AI Prism: schedule token key, created and rotated by the app; do not edit'

/** What the leader may do inside its lock. */
export interface KeyRotationTx {
  keys(): Promise<{ id: string; createdAt: Date; retiredAt: Date | null }[]>
  /** a second record of the same id changes nothing */
  recordCreated(id: string, at: Date): Promise<void>
  /** CLOSES THE FENCE of a key (retired_at). 'busy' when a seal in flight holds the key and the leader could not wait; 'closed' also when it was closed before. */
  closeFence(id: string, at: Date): Promise<'closed' | 'busy'>
  /** the owners whose ACTIVE grant is sealed with this key */
  ownersCarrying(id: string): Promise<string[]>
  /** marks those owners' grants for this key invalid(grant_expired); returns how many */
  expireGrants(owners: string[], id: string): Promise<number>
}
export interface KeyRotationStore {
  /** runs fn as the leader; null when another replica leads */
  lead<T>(fn: (tx: KeyRotationTx) => Promise<T>): Promise<T | null>
}

export interface TickResult {
  leader: boolean
  /** the id this tick created (null when it found the key already there) */
  created: string | null
  /** the keys whose fence this tick closed */
  fenced: string[]
  /** the keys whose UC secret this tick deleted */
  retired: string[]
  expiredGrants: number
  /** the newest key's id after the tick */
  primary: string | null
  /** a fixed code (uc_unavailable, uc_forbidden, key_ring_exhausted, rotation_failed...) or null */
  error: string | null
}

type RotationLog = { info: (msg: string) => void; warn: (msg: string) => void }

export interface KeyRotationOptions {
  api: UcSecretsApi
  store: KeyRotationStore
  catalog: string
  schema: string
  now?: () => Date
  /** 32 random bytes (the app's CSPRNG); injectable for tests */
  randomKey?: () => Buffer
  log?: RotationLog
  /** told after a key was created or retired, so the provider drops its cache */
  onChange?: () => void
}

export interface KeyRotation {
  tick(): Promise<TickResult>
  /** "Rotacionar chave agora" (incidents only): the same path, whatever the age of the newest key */
  rotateNow(): Promise<TickResult>
  start(intervalMs?: number): void
  stop(): void
}

const defaultLog: RotationLog = { info: (m) => logger.info(m), warn: (m) => logger.warn(m) }
const none = (leader: boolean): TickResult => ({ leader, created: null, fenced: [], retired: [], expiredGrants: 0, primary: null, error: null })

function codeOf(e: unknown): string {
  return e instanceof UcSecretsError ? String(e.code) : 'rotation_failed'
}

export function createKeyRotation(o: KeyRotationOptions): KeyRotation {
  const clock = o.now ?? (() => new Date())
  const random = o.randomKey ?? (() => randomBytes(32))
  const log = o.log ?? defaultLog
  const { api, catalog, schema } = o
  let timer: ReturnType<typeof setInterval> | null = null

  async function step(tx: KeyRotationTx, r: TickResult, force: boolean): Promise<void> {
    const now = clock()
    const present = new Map<string, Date | null>() // key id -> the secret's own created time
    for (const e of await api.list(catalog, schema)) {
      const id = parseKeySecretName(e.name)
      if (id) present.set(id, e.createdAt)
    }
    const meta = new Map((await tx.keys()).map((m) => [m.id, m]))
    // a key in UC that the metadata does not know (a leader that died between the two writes): record it, do not duplicate it
    for (const [id, createdAt] of present) {
      if (meta.has(id)) continue
      const at = createdAt ?? now
      await tx.recordCreated(id, at)
      meta.set(id, { id, createdAt: at, retiredAt: null })
    }
    const sorted = () => [...present.keys()].sort((a, b) => keyNumber(a) - keyNumber(b))

    const createKey = async (id: string) => {
      const r2 = await api.create(catalog, schema, keySecretName(id), random().toString('base64'), { comment: KEY_COMMENT, expireTime: new Date(now.getTime() + KEY_EXPIRE_AFTER_MS) })
      await tx.recordCreated(id, now)
      present.set(id, now)
      if (!meta.has(id)) meta.set(id, { id, createdAt: now, retiredAt: null })
      if (r2 === 'created') {
        r.created = id
        log.info(`key rotation: created ${id}`)
      }
    }

    const ids = sorted()
    if (ids.length === 0) {
      await createKey('k1')
    } else {
      const newest = ids[ids.length - 1]!
      if (force || now.getTime() - meta.get(newest)!.createdAt.getTime() >= ROTATE_AFTER_MS) {
        const next = keyNumber(newest) + 1
        if (next > MAX_KEY_NUMBER) {
          r.error = 'key_ring_exhausted'
          log.warn('key rotation: the key id space is exhausted (key_ring_exhausted)')
        } else {
          await createKey(`k${next}`)
        }
      }
    }
    r.primary = sorted().at(-1) ?? null

    // retire: fence, then carriers, then delete. A key is retired only while a LIVE higher key exists (the newest key never is); its immediate successor dates the gate and the deadline.
    const all = sorted()
    const isLive = (id: string) => present.has(id) && meta.get(id)!.retiredAt === null
    for (let i = 0; i < all.length - 1; i++) {
      const id = all[i]!
      if (!all.slice(i + 1).some(isLive)) continue
      const m = meta.get(id)!
      const succAge = now.getTime() - meta.get(all[i + 1]!)!.createdAt.getTime()
      if (m.retiredAt === null) {
        if (succAge < RETIRE_MIN_SUCCESSOR_AGE_MS) continue
        if ((await tx.closeFence(id, now)) === 'busy') {
          r.error = 'retire_busy'
          log.warn(`key rotation: ${id} is held by a seal in flight (retire_busy)`)
          continue
        }
        m.retiredAt = now
        r.fenced.push(id)
        log.info(`key rotation: fenced ${id}`)
      }
      const carriers = await tx.ownersCarrying(id)
      if (carriers.length > 0) {
        if (succAge < RETIRE_AFTER_MS) continue
        r.expiredGrants += await tx.expireGrants(carriers, id)
        // asked again, now that they are expired: a grant that could not be expired keeps the key alive
        if ((await tx.ownersCarrying(id)).length > 0) {
          r.error = 'key_still_carried'
          log.warn(`key rotation: ${id} is still carried after the expiry (key_still_carried)`)
          continue
        }
      }
      await api.remove(catalog, schema, keySecretName(id))
      present.delete(id)
      r.retired.push(id)
      log.info(`key rotation: retired ${id}`)
    }
  }

  async function run(force: boolean): Promise<TickResult> {
    const out = await o.store.lead(async (tx) => {
      const r = none(true)
      try {
        await step(tx, r, force)
      } catch (e) {
        r.error = r.error ?? codeOf(e)
        log.warn(`key rotation: stopped (${r.error})`)
      }
      return r
    })
    if (!out) return none(false)
    if (out.created || out.fenced.length > 0 || out.retired.length > 0) o.onChange?.()
    return out
  }

  return {
    tick: () => run(false),
    rotateNow: () => run(true),
    start(intervalMs = KEY_ROTATION_INTERVAL_MS) {
      if (timer) return
      const go = () => void run(false).catch(() => {})
      go()
      timer = setInterval(go, intervalMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    }
  }
}
