// The token key ring rotates itself (sched-g-t1, design-schedules-jobs.md §15.15.4): nobody rotates a key, ever.
//
// One replica at a time leads (pg_try_advisory_xact_lock, APR9: server/db/agentScheduler.ts withKeyRotationLeader). Each tick the leader
//   1. creates k1 when the schema holds no key (a replica that loses the race gets 409 "exists" and moves on: there is still one secret);
//   2. creates k(N+1) when the newest key is older than 90 days (or on "rotate now", for an incident: the same path);
//   3. retires kN, never before its successor exists in UC and has been there long enough for every replica to have loaded it (30 min):
//        - no active grant carries kN: its secret is deleted;
//        - some do: they wait until the successor is 97 days old, then those grants become invalid(grant_expired) (their refresh TTL has passed: every mint
//          rewrites the row under the primary, so a row still on kN went 90+ days without a mint) and the secret is deleted.
// Replicas pick the new key up within the provider's 10 minutes (server/tokenKeyStore.ts); until then they encrypt with kN, which all of them can read.
//
// The leader never logs a key and never returns one: a log line carries a key id and a code. A UC failure is a result code, not a throw: the old key keeps
// working, and the next tick tries again. The unit tests drive this with an in-memory store; the SQL, the lock and the RLS are proven on a real Postgres.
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
/** kN is not retired before k(N+1) is this old: a replica whose cache is stale may still encrypt with kN. */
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
  recordRetired(id: string, at: Date): Promise<void>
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
const none = (leader: boolean): TickResult => ({ leader, created: null, retired: [], expiredGrants: 0, primary: null, error: null })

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

    // retire: only a key that has a successor that exists in UC right now, and only once that successor is old enough
    const all = sorted()
    for (let i = 0; i < all.length - 1; i++) {
      const id = all[i]!
      const successor = all[i + 1]!
      if (!present.has(successor)) continue
      const succAge = now.getTime() - meta.get(successor)!.createdAt.getTime()
      if (succAge < RETIRE_MIN_SUCCESSOR_AGE_MS) continue
      const carriers = await tx.ownersCarrying(id)
      if (carriers.length > 0) {
        if (succAge < RETIRE_AFTER_MS) continue
        r.expiredGrants += await tx.expireGrants(carriers, id)
        // asked again, now that they are expired: a grant written under kN meanwhile (or one that could not be expired) keeps the key alive
        if ((await tx.ownersCarrying(id)).length > 0) {
          r.error = 'key_still_carried'
          log.warn(`key rotation: ${id} is still carried after the expiry (key_still_carried)`)
          continue
        }
      }
      await api.remove(catalog, schema, keySecretName(id))
      await tx.recordRetired(id, now)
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
    if (out.created || out.retired.length > 0) o.onChange?.()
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
