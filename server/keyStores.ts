// The two backends of the token key ring behind ONE interface (sched-k-secret-scope, design-schedules-jobs.md §15.20.3 to §15.20.5).
//
//   uc            Unity Catalog secrets: ONE fixed name per key id, `<catalog>.<schema>.schedules_token_key_k<N>`. The UC 409 makes a create write-once (server/domains/skills/ucSecrets.ts).
//   secret_scope  a workspace secret scope the app SP created itself: a NEW unique name per create, `<scope>/schedules_token_key_k<N>_<12 hex>`, because `secrets/put`
//                 OVERWRITES. The row of schedule_token_keys records which name is the key (store_ref); two leaders that race on k<N> leave two names, the row names one, the other
//                 was never live and the next tick deletes it (server/domains/schedules/keyRotation.ts).
//
// The DEPLOY picks the backend (SCHEDULES_KEY_STORE, written by scripts/schedules-oauth.sh); the app never switches on its own and never probes (Airflow and Grafana choose by
// config, design §15.20.1 precedents). The configured backend decides where NEW keys go; every recorded key is read from the backend its row names (Grafana's split).
//
// Nothing here logs. Errors keep the fixed codes of the two REST clients; no value, body, token or URL is ever in one.
import { randomBytes } from 'node:crypto'

import { createUcSecretsApi, UcSecretsError } from './domains/skills/ucSecrets.ts'
import type { UcSecretsApi } from './domains/skills/ucSecrets.ts'
import { createSecretScopesApi, SecretScopesError } from './secretScopes.ts'
import type { SecretScopesApi } from './secretScopes.ts'

export type KeyBackend = 'uc' | 'secret_scope'

export const KEY_NAME_PREFIX = 'schedules_token_key_'
const ID = 'k(?:0|[1-9][0-9]{0,2})'
const ID_RE = new RegExp(`^${ID}$`)
const UC_NAME_RE = new RegExp(`^${KEY_NAME_PREFIX}(${ID})$`)
const UC_REF_RE = new RegExp(`^([A-Za-z0-9_]{1,255})\\.([A-Za-z0-9_]{1,255})\\.${KEY_NAME_PREFIX}(${ID})$`)
const SCOPE_NAME_RE = new RegExp(`^${KEY_NAME_PREFIX}(${ID})_([0-9a-f]{12})$`)
const SCOPE_REF_RE = new RegExp(`^([A-Za-z0-9_.@-]{1,128})/${KEY_NAME_PREFIX}(${ID})_([0-9a-f]{12})$`)
const UC_LOCATION_RE = /^([A-Za-z0-9_]{1,255})\.([A-Za-z0-9_]{1,255})$/
const SCOPE_RE = /^[A-Za-z0-9_.@-]{1,128}$/
const DOTS_RE = /^\.+$/
const B64_32_RE = /^[A-Za-z0-9+/]{43}=$/

export function keySecretName(id: string): string {
  if (!ID_RE.test(id)) throw new Error('a key id is k<N>')
  return `${KEY_NAME_PREFIX}${id}`
}

/** The key id of a UC secret name, or null when it is not one of ours. */
export function parseKeySecretName(name: string): string | null {
  if (typeof name !== 'string') return null
  return UC_NAME_RE.exec(name)?.[1] ?? null
}

export const keyNumber = (id: string): number => Number(id.slice(1))

// ---- refs: the full address of one stored key --------------------------------------------------------------------------------------------------------------------------

/** `<catalog>.<schema>.schedules_token_key_k<N>` */
export function ucRef(location: string, id: string): string {
  if (!UC_LOCATION_RE.test(location)) throw new Error('a UC key location is <catalog>.<schema>')
  return `${location}.${keySecretName(id)}`
}
export function parseUcRef(ref: string): { location: string; id: string } | null {
  const m = typeof ref === 'string' ? UC_REF_RE.exec(ref) : null
  return m ? { location: `${m[1]}.${m[2]}`, id: m[3]! } : null
}

/** `<scope>/schedules_token_key_k<N>_<12 hex>` */
export function scopeRef(scope: string, id: string, nonce: string): string {
  if (!SCOPE_RE.test(scope) || DOTS_RE.test(scope)) throw new Error('a scope name is 1 to 128 of A-Za-z0-9_.@-')
  if (!/^[0-9a-f]{12}$/.test(nonce)) throw new Error('a key nonce is 12 lowercase hex characters')
  keySecretName(id)
  return `${scope}/${KEY_NAME_PREFIX}${id}_${nonce}`
}
export function parseScopeRef(ref: string): { location: string; id: string; nonce: string } | null {
  const m = typeof ref === 'string' ? SCOPE_REF_RE.exec(ref) : null
  return m && !DOTS_RE.test(m[1]!) ? { location: m[1]!, id: m[2]!, nonce: m[3]! } : null
}

// ---- the interface ------------------------------------------------------------------------------------------------------------------------------------------------------

export interface KeyListing {
  ref: string
  id: string
  /** informational only: nothing about key safety depends on it (the database is the fence) */
  createdAt: Date | null
}

/** exposed: the scope can be read by someone besides the app SP (or the ACL cannot be shown to be exactly ours). missing: inspect only; the scope does not exist. */
export type StoreHealth = { state: 'ready' } | { state: 'exposed'; extra: string[] } | { state: 'missing' }

export interface KeyStore {
  readonly backend: KeyBackend
  /** the location (`<catalog>.<schema>` or the scope) a ref of THIS backend lives in, or null when it is not a ref of this backend */
  locationOf(ref: string): string | null
  /** our key names in a location; a location that does not exist lists as empty */
  list(location: string): Promise<KeyListing[]>
  /** the value as base64 of the 32 bytes */
  read(ref: string): Promise<string>
  /** `created` is false when the name already existed (UC: a racing leader). A scope never answers false: every create is its own name. */
  create(location: string, id: string, valueB64: string, o: { comment: string; expireTime: Date; nonce?: string }): Promise<{ ref: string; created: boolean }>
  remove(ref: string): Promise<'deleted' | 'absent'>
  /** makes the location usable for NEW keys: UC has nothing to do; a scope is created (as the app) when absent, then its ACL must be exactly {app SP: MANAGE} */
  prepare(location: string): Promise<StoreHealth>
  /** the ACL verdict without creating anything */
  inspect(location: string): Promise<StoreHealth>
  /** deletes an EMPTIED location (a scope that holds no key at all, ours or foreign); a schema is never dropped */
  dropIfEmpty(location: string): Promise<boolean>
}

export type KeyStores = Record<KeyBackend, KeyStore>

// ---- Unity Catalog secrets ----------------------------------------------------------------------------------------------------------------------------------------------

function ucLocation(location: string): { catalog: string; schema: string } {
  const m = UC_LOCATION_RE.exec(location)
  if (!m) throw new UcSecretsError('uc_bad_request')
  return { catalog: m[1]!, schema: m[2]! }
}

export function createUcKeyStore(api: UcSecretsApi): KeyStore {
  return {
    backend: 'uc',
    locationOf: (ref) => parseUcRef(ref)?.location ?? null,
    async list(location) {
      const { catalog, schema } = ucLocation(location)
      return (await api.list(catalog, schema)).flatMap((e) => {
        const id = parseKeySecretName(e.name)
        return id ? [{ ref: ucRef(location, id), id, createdAt: e.createdAt }] : []
      })
    },
    async read(ref) {
      const p = parseUcRef(ref)
      if (!p) throw new UcSecretsError('uc_bad_request')
      const { catalog, schema } = ucLocation(p.location)
      return api.getValue(catalog, schema, keySecretName(p.id))
    },
    async create(location, id, valueB64, o) {
      const { catalog, schema } = ucLocation(location)
      const outcome = await api.create(catalog, schema, keySecretName(id), valueB64, { comment: o.comment, expireTime: o.expireTime })
      return { ref: ucRef(location, id), created: outcome === 'created' }
    },
    async remove(ref) {
      const p = parseUcRef(ref)
      if (!p) throw new UcSecretsError('uc_bad_request')
      const { catalog, schema } = ucLocation(p.location)
      return api.remove(catalog, schema, keySecretName(p.id))
    },
    prepare: async () => ({ state: 'ready' }),
    inspect: async () => ({ state: 'ready' }),
    dropIfEmpty: async () => false
  }
}

// ---- a workspace secret scope ------------------------------------------------------------------------------------------------------------------------------------------

export function createScopeKeyStore(api: SecretScopesApi, o: { principal: () => string | null }): KeyStore {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

  async function inspect(scope: string): Promise<StoreHealth> {
    let acls: { principal: string; permission: string }[]
    try {
      acls = await api.listAcls(scope)
    } catch (e) {
      if (e instanceof SecretScopesError && e.code === 'scope_not_found') return { state: 'missing' }
      // a scope the app cannot read the ACL of is a scope the app does not manage: somebody else's (a squatted name)
      if (e instanceof SecretScopesError && e.code === 'scope_forbidden') return { state: 'exposed', extra: [] }
      throw e
    }
    const me = o.principal()
    if (!me) return { state: 'exposed', extra: [] } // the ACL cannot be shown to be exactly ours
    const extra = [...new Set(acls.filter((a) => !same(a.principal, me)).map((a) => a.principal))].sort()
    const manages = acls.some((a) => same(a.principal, me) && a.permission === 'MANAGE')
    return manages && extra.length === 0 ? { state: 'ready' } : { state: 'exposed', extra }
  }

  return {
    backend: 'secret_scope',
    locationOf: (ref) => parseScopeRef(ref)?.location ?? null,
    async list(scope) {
      let keys: { key: string; updatedAt: Date | null }[]
      try {
        keys = await api.list(scope)
      } catch (e) {
        if (e instanceof SecretScopesError && e.code === 'scope_not_found') return []
        throw e
      }
      return keys.flatMap((k) => {
        const m = SCOPE_NAME_RE.exec(k.key)
        return m ? [{ ref: scopeRef(scope, m[1]!, m[2]!), id: m[1]!, createdAt: k.updatedAt }] : []
      })
    },
    async read(ref) {
      const p = parseScopeRef(ref)
      if (!p) throw new SecretScopesError('scope_bad_request')
      return api.getValue(p.location, `${KEY_NAME_PREFIX}${p.id}_${p.nonce}`)
    },
    async create(scope, id, valueB64, o2) {
      if (!B64_32_RE.test(valueB64)) throw new SecretScopesError('scope_bad_request')
      const bytes = Buffer.from(valueB64, 'base64')
      const ref = scopeRef(scope, id, o2.nonce ?? randomBytes(6).toString('hex'))
      await api.put(scope, ref.slice(ref.lastIndexOf('/') + 1), bytes)
      return { ref, created: true }
    },
    async remove(ref) {
      const p = parseScopeRef(ref)
      if (!p) throw new SecretScopesError('scope_bad_request')
      return api.remove(p.location, `${KEY_NAME_PREFIX}${p.id}_${p.nonce}`)
    },
    async prepare(scope) {
      let health = await inspect(scope)
      if (health.state !== 'missing') return health
      await api.createScope(scope) // MANAGE goes to the caller: the app SP. 'exists' (a racing leader, or a squatter) is settled by the ACL check below
      health = await inspect(scope)
      return health.state === 'missing' ? { state: 'exposed', extra: [] } : health
    },
    inspect,
    async dropIfEmpty(scope) {
      let keys: unknown[]
      try {
        keys = await api.list(scope)
      } catch (e) {
        if (e instanceof SecretScopesError && e.code === 'scope_not_found') return false
        throw e
      }
      if (keys.length > 0) return false // a key is in it (ours still draining, or somebody else's): not ours to delete
      return (await api.deleteScope(scope)) === 'deleted'
    }
  }
}

/** The two stores a deployment may have, with the app's own REST clients. `principal` is the app SP's application id (DATABRICKS_CLIENT_ID). */
export function createKeyStores(env: Record<string, string | undefined> = process.env): KeyStores {
  return {
    uc: createUcKeyStore(createUcSecretsApi()),
    secret_scope: createScopeKeyStore(createSecretScopesApi(), { principal: () => String(env.DATABRICKS_CLIENT_ID ?? '').trim() || null })
  }
}

// ---- the deploy-written config ------------------------------------------------------------------------------------------------------------------------------------------

/** The catalog and schema of the UC key secrets: the app's own (TOOLS_CATALOG / TOOLS_SCHEMA), unless SCHEDULES_KEY_CATALOG / SCHEDULES_KEY_SCHEMA say otherwise. */
export function keyStoreLocation(env: Record<string, string | undefined> = process.env): { catalog: string; schema: string } {
  const pick = (...v: (string | undefined)[]) => v.map((x) => String(x ?? '').trim()).find(Boolean)
  return { catalog: pick(env.SCHEDULES_KEY_CATALOG, env.TOOLS_CATALOG) ?? 'ai_prism', schema: pick(env.SCHEDULES_KEY_SCHEMA, env.TOOLS_SCHEMA) ?? 'default' }
}

export type KeyStoreReason = 'privilege_model_1_0' | 'operator'
export type KeyStoreConfig = { ok: true; backend: KeyBackend; location: string; reason: KeyStoreReason | null } | { ok: false; code: 'key_store_misconfigured' }

/**
 * What the deploy decided (design §15.20.3): SCHEDULES_KEY_STORE = `uc` (the default when unset) or exactly `secret_scope`; the scope name from SCHEDULES_KEY_SCOPE or
 * `aiprism-<app>-schedule-keys`; SCHEDULES_KEY_STORE_REASON only to be SHOWN. Anything it does not understand FAILS CLOSED (a typo never picks another backend).
 * AI_PRISM_TOKEN_KEYS (the old env ring) is not read.
 */
export function keyStoreConfig(env: Record<string, string | undefined> = process.env): KeyStoreConfig {
  const bad = { ok: false, code: 'key_store_misconfigured' } as const
  const raw = env.SCHEDULES_KEY_STORE
  const store = raw === undefined || raw === '' ? 'uc' : raw
  const r = env.SCHEDULES_KEY_STORE_REASON
  const reason: KeyStoreReason | null = r === 'privilege_model_1_0' || r === 'operator' ? r : null
  if (store === 'uc') {
    const w = keyStoreLocation(env)
    const location = `${w.catalog}.${w.schema}`
    return UC_LOCATION_RE.test(location) ? { ok: true, backend: 'uc', location, reason } : bad
  }
  if (store === 'secret_scope') {
    const explicit = String(env.SCHEDULES_KEY_SCOPE ?? '').trim()
    const app = String(env.DATABRICKS_APP_NAME ?? '').trim()
    const scope = explicit || (app ? `aiprism-${app}-schedule-keys` : '')
    return scope && SCOPE_RE.test(scope) && !DOTS_RE.test(scope) ? { ok: true, backend: 'secret_scope', location: scope, reason } : bad
  }
  return bad
}
