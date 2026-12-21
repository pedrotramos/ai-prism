// The token key ring rotates itself (sched-g-t1, design-schedules-jobs.md §15.15.4; sched-k-secret-scope §15.20): nobody rotates a key, ever. THE DATABASE IS THE FENCE (r4): the
// state of a key is its row in schedule_token_keys (migration 0056), a key is live while retired_at IS NULL, and every seal is checked against that row in the sealing
// transaction (aip_token_key_fence, FOR SHARE). Nothing here relies on a clock, a cache TTL or a create_time for SAFETY.
//
// The ring lives in the CONFIGURED backend (the deploy's choice: Unity Catalog secrets, or an app-SP-created workspace secret scope), and every row records the backend and
// address of its key (migration 0057). One replica at a time leads (pg_try_advisory_xact_lock, APR9: server/db/agentScheduler.ts withKeyRotationLeader). Each tick the leader
//   0. makes the configured location ready (a scope: created as the app SP when absent; its ACL must be EXACTLY {app SP: MANAGE}, else key_store_exposed: nothing is created,
//      nothing is written, no ACL is ever touched, and decryption goes on elsewhere), and lists every location a row points at (a failing one costs only its own keys);
//   1. settles what the stores hold that no row names: a UC key of an unrecorded id is ADOPTED; in a scope, one name of an unrecorded id is adopted and the others deleted, and
//      every name of an id that already has a row is deleted (a leader that lost a race, or its lock, mid-put: names are unique per create, so a live value is never overwritten);
//   2. creates the next key IN THE CONFIGURED BACKEND when there is none, when the newest live key is older than 90 days, on "rotate now" (an incident: the same path), or when
//      the newest live key sits in another backend or location (a backend switch is ONE forced rotation, no 90-day wait), and records its row, which makes it the primary.
//      Ids are global and monotonic: the next id is max(row ids, listed ids) + 1, so an id is never reused across backends;
//   3. retires kN, in this order, in the backend its row names:
//        a. CLOSE THE FENCE: retired_at. It waits for every seal in flight (they hold the row), and after it no seal passes. If it cannot get the row in time: busy,
//           nothing else happens this tick. (Waiting 30 min after the successor's row exists first is only an optimisation: replicas converge, no seal is redone.)
//        b. look for carriers (the active grants still sealed with kN): they keep decrypting with kN, which stays where it is. 97 days after the successor they are marked
//           invalid(grant_expired) (every mint rewrites the row under the live primary, so a row still on kN went that long without one);
//        c. only when no carrier remains (asked again after the expiry), delete the secret;
//   4. deletes an EMPTIED scope that no longer is the configured one (a scope that still holds any key, ours or foreign, is never deleted).
// A store failure is a result code, never a throw: the old key keeps working, and the next tick tries again. The leader never logs a key and never returns one.
import { randomBytes } from 'node:crypto'

import { UcSecretsError } from '../skills/ucSecrets.ts'
import { SecretScopesError } from '../../secretScopes.ts'
import { keyNumber, ucRef } from '../../keyStores.ts'
import type { KeyBackend, KeyListing, KeyStore, KeyStores } from '../../keyStores.ts'
import { logger } from '../../log.ts'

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

/** One row of schedule_token_keys as the leader sees it. */
export interface KeyRow {
  id: string
  createdAt: Date
  retiredAt: Date | null
  backend: KeyBackend
  /** where the key is stored; null = a UC key from before migration 0057 (the leader backfills it) */
  storeRef: string | null
}

/** What the leader may do inside its lock. */
export interface KeyRotationTx {
  keys(): Promise<KeyRow[]>
  /** records a key with the backend and address it lives at. A second record of the same id changes nothing and returns the WINNER's, so a leader that lost a race can tell. */
  recordCreated(id: string, at: Date, where: { backend: KeyBackend; ref: string }): Promise<{ backend: KeyBackend; ref: string }>
  /** fills the ref of a UC row from before 0057 (only a NULL ref) */
  setRef(id: string, ref: string): Promise<void>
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
  /** the id this tick created (null when it found the key already there, lost the race, or created nothing) */
  created: string | null
  /** the keys whose fence this tick closed */
  fenced: string[]
  /** the keys whose secret this tick deleted */
  retired: string[]
  expiredGrants: number
  /** the newest key's id after the tick */
  primary: string | null
  /** a fixed code (uc_unavailable, scope_forbidden, key_store_exposed, key_ring_exhausted, rotation_failed...) or null */
  error: string | null
}

type RotationLog = { info: (msg: string) => void; warn: (msg: string) => void }

export interface KeyRotationOptions {
  /** the stores this deployment may use: the configured backend's, and the other one's while its keys drain */
  stores: Partial<KeyStores>
  /** where NEW keys go: the deploy's config (server/keyStores.ts keyStoreConfig) */
  configured: { backend: KeyBackend; location: string }
  /** `<catalog>.<schema>` a UC row from before 0057 (no ref) lives in; default: the configured location when it is a UC one */
  ucLocation?: string
  store: KeyRotationStore
  now?: () => Date
  /** 32 random bytes (the app's CSPRNG); injectable for tests */
  randomKey?: () => Buffer
  log?: RotationLog
  /** told after a key was created, fenced or retired, so the provider drops its cache */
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
  return e instanceof UcSecretsError || e instanceof SecretScopesError ? String(e.code) : 'rotation_failed'
}

export function createKeyRotation(o: KeyRotationOptions): KeyRotation {
  const clock = o.now ?? (() => new Date())
  const random = o.randomKey ?? (() => randomBytes(32))
  const log = o.log ?? defaultLog
  const ucLocation = o.ucLocation ?? (o.configured.backend === 'uc' ? o.configured.location : '')
  const cfg = o.configured
  let timer: ReturnType<typeof setInterval> | null = null

  /** a key as the leader sees it in one tick: its row, the store that holds it, where it is, and whether the listing of that location showed it */
  type Entry = { row: KeyRow; ref: string | null; store: KeyStore | undefined; location: string | null; listed: boolean | null }

  async function step(tx: KeyRotationTx, r: TickResult, force: boolean): Promise<void> {
    const now = clock()
    const note = (code: string) => {
      r.error = r.error ?? code
    }
    const configuredStore = o.stores[cfg.backend]
    if (!configuredStore) throw new Error('no store for the configured backend')

    // 0. the configured location is ready for NEW keys (a scope: created as the app, ACL exactly ours); never fatal for the drain below
    let canCreate = true
    try {
      const health = await configuredStore.prepare(cfg.location)
      if (health.state !== 'ready') {
        canCreate = false
        note('key_store_exposed')
        log.warn('key rotation: the secret scope can be read by others (key_store_exposed); no key is created')
      }
    } catch (e) {
      canCreate = false
      const code = codeOf(e)
      note(code)
      log.warn(`key rotation: the configured location is not ready (${code})`)
    }

    const refOf = (row: KeyRow): string | null => {
      if (row.storeRef) return row.storeRef
      if (row.backend !== 'uc') return null
      try {
        return ucRef(ucLocation, row.id)
      } catch {
        return null
      }
    }
    const rows: KeyRow[] = (await tx.keys()).map((x) => ({ ...x })).sort((a, b) => keyNumber(a.id) - keyNumber(b.id))

    // backfill the ref of a UC row from before 0057
    for (const row of rows) {
      if (row.backend === 'uc' && !row.storeRef) {
        const ref = refOf(row)
        if (ref) {
          await tx.setRef(row.id, ref)
          row.storeRef = ref
        }
      }
    }

    // the locations rows point at (and the configured one): listed once each; a location that cannot be listed costs only its own keys
    const listings = new Map<string, KeyListing[] | null>()
    const key = (backend: KeyBackend, location: string) => `${backend}\u0000${location}`
    const locationOfRow = (row: KeyRow): string | null => {
      const ref = refOf(row)
      return ref ? (o.stores[row.backend]?.locationOf(ref) ?? null) : null
    }
    const wanted: { backend: KeyBackend; location: string }[] = [{ backend: cfg.backend, location: cfg.location }]
    for (const row of rows) {
      const location = locationOfRow(row)
      if (location && !wanted.some((w) => w.backend === row.backend && w.location === location)) wanted.push({ backend: row.backend, location })
    }
    for (const w of wanted) {
      try {
        listings.set(key(w.backend, w.location), await o.stores[w.backend]!.list(w.location))
      } catch (e) {
        listings.set(key(w.backend, w.location), null)
        const code = codeOf(e)
        note(code)
        log.warn(`key rotation: a key location cannot be listed (${code})`)
      }
    }
    const configuredListing = listings.get(key(cfg.backend, cfg.location)) ?? null
    const refsOfRows = () => new Set(rows.map((x) => refOf(x)).filter((x): x is string => !!x))

    // 1. what the configured location holds that no row names. A UC key of an unrecorded id is adopted (its name is fixed per id). In a scope the names are unique per create:
    //    for an unrecorded id ONE name (the lowest) is adopted and the rest deleted; for an id that has a row EVERY unrecorded name is an orphan and is deleted.
    if (configuredListing) {
      const known = refsOfRows()
      const orphans = configuredListing.filter((e) => !known.has(e.ref))
      const byId = new Map<string, KeyListing[]>()
      for (const e of orphans) byId.set(e.id, [...(byId.get(e.id) ?? []), e])
      for (const [id, list] of [...byId].sort((a, b) => keyNumber(a[0]) - keyNumber(b[0]))) {
        list.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0))
        const hasRow = rows.some((x) => x.id === id)
        const doomed: KeyListing[] = []
        if (!hasRow) {
          const pick = list[0]!
          const winner = await tx.recordCreated(id, pick.createdAt ?? now, { backend: cfg.backend, ref: pick.ref })
          if (winner.ref === pick.ref && winner.backend === cfg.backend) {
            rows.push({ id, createdAt: pick.createdAt ?? now, retiredAt: null, backend: cfg.backend, storeRef: pick.ref })
            log.info(`key rotation: adopted ${id}`)
          } else {
            doomed.push(pick)
          }
          doomed.push(...list.slice(1))
        } else {
          doomed.push(...list)
        }
        // a UC name is fixed per id: it is never "deleted as an orphan" (it is not ours to guess about); only a scope's unique names are
        if (cfg.backend === 'secret_scope') {
          for (const d of doomed) {
            try {
              await configuredStore.remove(d.ref)
              log.info(`key rotation: deleted an orphan of ${id}`)
            } catch (e) {
              note(codeOf(e))
            }
          }
        }
      }
      rows.sort((a, b) => keyNumber(a.id) - keyNumber(b.id))
    }

    // each key as seen now: where it is, and whether its location's listing showed it (unknown when the listing failed: it is then treated as present and never deleted blind)
    const entries = (): Entry[] =>
      rows.map((row) => {
        const ref = refOf(row)
        const store = o.stores[row.backend]
        const location = locationOfRow(row)
        const list = location ? (listings.get(key(row.backend, location)) ?? null) : null
        return { row, ref, store, location, listed: list ? list.some((e) => e.ref === ref) : null }
      })
    const present = (e: Entry) => e.listed !== false // listed, or unknown
    const live = (e: Entry) => e.row.retiredAt === null

    // 2. create the next key in the configured backend
    const all0 = entries().filter(present)
    const newestLive = [...all0].filter(live).at(-1)
    const newest = all0.at(-1)
    const inConfigured = (e: Entry) => e.row.backend === cfg.backend && e.location === cfg.location
    const idsSeen = [...rows.map((x) => keyNumber(x.id)), ...[...listings.values()].flatMap((l) => (l ?? []).map((e) => keyNumber(e.id)))]
    const want: 'none' | 'first' | 'force' | 'switch' | 'age' = all0.length === 0 || !newestLive ? 'first' : force ? 'force' : !inConfigured(newestLive) ? 'switch' : newest && now.getTime() - newest.row.createdAt.getTime() >= ROTATE_AFTER_MS ? 'age' : 'none'
    if (want !== 'none') {
      const nextNumber = Math.max(0, ...idsSeen) + 1
      if (nextNumber > MAX_KEY_NUMBER) {
        note('key_ring_exhausted')
        log.warn('key rotation: the key id space is exhausted (key_ring_exhausted)')
      } else if (!canCreate) {
        // exposed or not ready: already reported; nothing is created, nothing is written
      } else if (!configuredListing) {
        // the configured location cannot be listed: creating blind could duplicate a key whose row was never recorded
      } else {
        const id = `k${nextNumber}`
        const created = await configuredStore.create(cfg.location, id, random().toString('base64'), { comment: KEY_COMMENT, expireTime: new Date(now.getTime() + KEY_EXPIRE_AFTER_MS) })
        const winner = await tx.recordCreated(id, now, { backend: cfg.backend, ref: created.ref })
        if (winner.ref === created.ref && winner.backend === cfg.backend) {
          rows.push({ id, createdAt: now, retiredAt: null, backend: cfg.backend, storeRef: created.ref })
          configuredListing.push({ ref: created.ref, id, createdAt: now })
          if (created.created) {
            r.created = id
            log.info(`key rotation: created ${id}`)
          }
        } else if (created.created) {
          // another leader recorded this id first: what this one wrote is an orphan that was never live; delete it (never the row's own name)
          try {
            await configuredStore.remove(created.ref)
          } catch (e) {
            note(codeOf(e))
          }
          log.info(`key rotation: lost the race for ${id}`)
        }
        rows.sort((a, b) => keyNumber(a.id) - keyNumber(b.id))
      }
    }
    r.primary = entries().filter(present).at(-1)?.row.id ?? null

    // 3. retire: fence, then carriers, then delete. A key is retired only while a LIVE higher key exists (the newest key never is); its immediate successor dates the gate and the deadline.
    const all = entries().filter(present)
    for (let i = 0; i < all.length - 1; i++) {
      const e = all[i]!
      const id = e.row.id
      if (!all.slice(i + 1).some(live)) continue
      if (!e.store || !e.ref) continue
      const succAge = now.getTime() - all[i + 1]!.row.createdAt.getTime()
      if (e.row.retiredAt === null) {
        if (succAge < RETIRE_MIN_SUCCESSOR_AGE_MS) continue
        if ((await tx.closeFence(e.row.id, now)) === 'busy') {
          note('retire_busy')
          log.warn(`key rotation: ${id} is held by a seal in flight (retire_busy)`)
          continue
        }
        e.row.retiredAt = now
        r.fenced.push(e.row.id)
        log.info(`key rotation: fenced ${id}`)
      }
      if (e.listed !== true) continue // never delete what the listing did not show (its location could not be listed)
      const carriers = await tx.ownersCarrying(e.row.id)
      if (carriers.length > 0) {
        if (succAge < RETIRE_AFTER_MS) continue
        r.expiredGrants += await tx.expireGrants(carriers, e.row.id)
        // asked again, now that they are expired: a grant that could not be expired keeps the key alive
        if ((await tx.ownersCarrying(e.row.id)).length > 0) {
          note('key_still_carried')
          log.warn(`key rotation: ${id} is still carried after the expiry (key_still_carried)`)
          continue
        }
      }
      await e.store.remove(e.ref)
      const list = e.location ? listings.get(key(e.row.backend, e.location)) : null
      if (list) listings.set(key(e.row.backend, e.location!), list.filter((x) => x.ref !== e.ref))
      r.retired.push(e.row.id)
      log.info(`key rotation: retired ${id}`)
    }

    // 4. an EMPTIED scope that is no longer the configured one goes (dropIfEmpty never deletes a scope that holds any key, ours or foreign)
    for (const w of wanted) {
      if (w.backend !== 'secret_scope' || (cfg.backend === 'secret_scope' && w.location === cfg.location)) continue
      const list = listings.get(key(w.backend, w.location))
      if (!list || list.length > 0) continue
      try {
        if (await o.stores.secret_scope!.dropIfEmpty(w.location)) log.info('key rotation: deleted an emptied scope')
      } catch (e) {
        note(codeOf(e))
      }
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
