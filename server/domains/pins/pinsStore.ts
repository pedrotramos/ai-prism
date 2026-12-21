// The caller's pins (migration 0063, user_pins). A pin is a per-viewer preference over four kinds; the reference is a string
// (a chat or project id, an agent catalog key, 'deck:45'). Every statement names the caller and runs under row-level security
// (owner-only), so one user never reads, writes or deletes another's. The routes talk to a PinStore, not to SQL.
//
// A pin must never reveal an object the viewer cannot see: PUT checks the target with the SAME predicates the app uses to read it
// (sessionAccessSql, project membership, artifactReadSql); an agent is checked by the route against the catalog the caller can run.
// There is no foreign key (the reference is polymorphic), so a pin whose target is gone or no longer visible is filtered when it is read.
import { withTx } from '../../db/pool.ts'
import type { DbClient, Ident } from '../../db/pool.ts'
import { memberOfProjectSql, sessionAccessSql } from '../../ownerScopedWrites.ts'
import { artifactReadSql, ARTIFACT_TABLE } from '../artifacts/artifactAccess.ts'
import type { ArtifactKind } from '../artifacts/artifactAccess.ts'
import { MAX_PINS_PER_KIND } from '../../../shared/contracts/pins.ts'
import type { Pin, PinKind } from '../../../shared/contracts/pins.ts'

export const LIST_PINS_SQL = `SELECT kind, ref, pinned_at FROM user_pins WHERE user_email = $1 ORDER BY pinned_at DESC, kind, ref`
export const UPSERT_PIN_SQL = `INSERT INTO user_pins (user_email, kind, ref) VALUES ($1, $2, $3)
         ON CONFLICT (user_email, kind, ref) DO UPDATE SET user_email = EXCLUDED.user_email
         RETURNING kind, ref, pinned_at`
export const DELETE_PIN_SQL = `DELETE FROM user_pins WHERE user_email = $1 AND kind = $2 AND ref = $3`
const COUNT_PINS_SQL = `SELECT count(*)::int AS n FROM user_pins WHERE user_email = $1 AND kind = $2`

const ID = /^[0-9]{1,18}$/
const ARTIFACT = new RegExp(`^(${Object.keys(ARTIFACT_TABLE).join('|')}):([0-9]{1,18})$`)

/** The shape a reference of `kind` must have (an agent key's grammar is the catalog's, checked by the route). */
export function refShapeOk(kind: PinKind, ref: string): boolean {
  if (kind === 'chat' || kind === 'project') return ID.test(ref)
  if (kind === 'artifact') return ARTIFACT.test(ref)
  return true
}

export type PutResult = { status: 'ok'; pin: Pin } | { status: 'not_found' } | { status: 'limit' }

export interface PinStore {
  /** The caller's pins, newest first; a chat, project or artifact she can no longer see is not listed. An agent is NOT filtered here (the catalog is not in Postgres): the route asks the registry as the caller. */
  list(email: Ident, token: Ident): Promise<Pin[]>
  /** Pins `ref`; `agentVisible` is the route's verdict for an agent (the catalog is not in Postgres). Pinning twice is the same pin. */
  put(email: Ident, token: Ident, kind: PinKind, ref: string, agentVisible?: boolean): Promise<PutResult>
  remove(email: Ident, token: Ident, kind: PinKind, ref: string): Promise<void>
}

const toPin = (r: { kind: PinKind; ref: string; pinned_at: Date | string }): Pin => ({ kind: r.kind, ref: r.ref, pinnedAt: new Date(r.pinned_at).toISOString() })

/** Does the caller still see the target? One statement per kind; the artifact predicate is the one that serves the artifacts list. */
async function visibleRefs(c: DbClient, email: string, kind: PinKind, refs: string[]): Promise<Set<string>> {
  if (!refs.length || kind === 'agent') return new Set(refs)
  if (kind === 'chat') {
    const r = await c.query(`SELECT s.id::text AS id FROM chat_sessions s WHERE s.id = ANY ($2::bigint[]) AND NOT COALESCE(s.ephemeral, false) AND ${sessionAccessSql('s', '$1')}`, [email, refs])
    return new Set(r.rows.map((x: { id: string }) => x.id))
  }
  if (kind === 'project') {
    const r = await c.query(`SELECT p.id::text AS id FROM projects p WHERE p.id = ANY ($1::bigint[]) AND ${memberOfProjectSql('p.id')}`, [refs])
    return new Set(r.rows.map((x: { id: string }) => x.id))
  }
  const out = new Set<string>()
  for (const k of Object.keys(ARTIFACT_TABLE) as ArtifactKind[]) {
    const ids = refs.map((r) => ARTIFACT.exec(r)).filter((m): m is RegExpExecArray => !!m && m[1] === k).map((m) => m[2]!)
    if (!ids.length) continue
    const r = await c.query(`SELECT a.id::text AS id FROM ${ARTIFACT_TABLE[k]} a WHERE a.id = ANY ($2::bigint[]) AND ${artifactReadSql('a', '$1', k)}`, [email, ids])
    for (const x of r.rows as { id: string }[]) out.add(`${k}:${x.id}`)
  }
  return out
}

/** The store over a transaction already set to the caller's identity (the pg tests call these directly). */
export async function listPins(c: DbClient, email: string): Promise<Pin[]> {
  const all = (await c.query(LIST_PINS_SQL, [email])).rows as { kind: PinKind; ref: string; pinned_at: Date }[]
  const keep = new Set<string>()
  for (const kind of ['chat', 'project', 'artifact'] as const) {
    const refs = all.filter((p) => p.kind === kind && refShapeOk(kind, p.ref)).map((p) => p.ref)
    for (const r of await visibleRefs(c, email, kind, refs)) keep.add(`${kind}:${r}`)
  }
  return all.filter((p) => p.kind === 'agent' || keep.has(`${p.kind}:${p.ref}`)).map(toPin)
}

export async function putPin(c: DbClient, email: string, kind: PinKind, ref: string, agentVisible = false): Promise<PutResult> {
  const seen = kind === 'agent' ? agentVisible : (await visibleRefs(c, email, kind, [ref])).has(ref)
  if (!seen) return { status: 'not_found' }
  const existing = await c.query(`SELECT 1 FROM user_pins WHERE user_email = $1 AND kind = $2 AND ref = $3`, [email, kind, ref])
  if (!existing.rows.length) {
    // a new pin: the cap counts the pins she still has (a dangling one is pruned first, so it never blocks). Two simultaneous first pins of one
    // user can both pass the count (no lock: the advisory-lock registry is for sweeps); the cap is a courtesy limit, so the overshoot is bounded and harmless
    await pruneDangling(c, email, kind)
    if ((await c.query(COUNT_PINS_SQL, [email, kind])).rows[0].n >= MAX_PINS_PER_KIND) return { status: 'limit' }
  }
  const w = await c.query(UPSERT_PIN_SQL, [email, kind, ref])
  return { status: 'ok', pin: toPin(w.rows[0]) }
}

async function pruneDangling(c: DbClient, email: string, kind: PinKind): Promise<void> {
  if (kind === 'agent') return
  const mine = (await c.query(`SELECT ref FROM user_pins WHERE user_email = $1 AND kind = $2`, [email, kind])).rows.map((r: { ref: string }) => r.ref)
  const live = await visibleRefs(c, email, kind, mine.filter((r: string) => refShapeOk(kind, r)))
  const gone = mine.filter((r: string) => !live.has(r))
  if (gone.length) await c.query(`DELETE FROM user_pins WHERE user_email = $1 AND kind = $2 AND ref = ANY ($3::text[])`, [email, kind, gone])
}

export const pgPinStore: PinStore = {
  async list(email, token) {
    return withTx(email, token, (c: DbClient) => listPins(c, String(email))) as Promise<Pin[]>
  },
  async put(email, token, kind, ref, agentVisible) {
    return withTx(email, token, (c: DbClient) => putPin(c, String(email), kind, ref, agentVisible)) as Promise<PutResult>
  },
  async remove(email, token, kind, ref) {
    await withTx(email, token, (c: DbClient) => c.query(DELETE_PIN_SQL, [String(email), kind, ref]))
  },
}
