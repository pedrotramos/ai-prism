// The workspace secrets REST client of the secret-scope key backend (sched-k-secret-scope, design-schedules-jobs.md §15.20.1, §15.20.4).
//
// On a metastore whose UC privilege model is 1.0, CREATE SECRET cannot be granted, so the key ring may live in a workspace secret scope instead (D-7'). The app SP
// creates that scope ITSELF (no initial_manage_principal: MANAGE goes to the caller) and then reads, writes and deletes keys in it over /api/2.0/secrets/*, with its
// OWN token (server/db.ts appServiceToken). It never has a client for anything else here.
//
// Nothing here logs, and an error carries a FIXED CODE and a fixed message: never the response body (it may echo a value), the token, the request body, the scope,
// the key name or the URL. The wire shape below is documented behaviour that T0 has not yet confirmed on a live workspace: every assumption is in SECRET_SCOPES, in
// one place, and goes into the PR body under "Checked by T0".
import { appServiceToken } from './db/pool.ts'
import { workspaceHost } from './authz.ts'

export const SECRET_SCOPES = Object.freeze({
  /** under the workspace host */
  path: '/api/2.0/secrets',
  checkedByT0: Object.freeze([
    'P2: the app SP can POST scopes/create {scope} (no initial_manage_principal: MANAGE goes to the caller), put, get, list, acls/list, delete, and delete the scope',
    'P2: an existing scope name answers 400 RESOURCE_ALREADY_EXISTS; a missing scope or key answers 404 (or 400) RESOURCE_DOES_NOT_EXIST',
    'P3: put with bytes_value (base64 of the 32 raw bytes) leaves no value in the putSecret audit row (the plain-text variant of the field is listed among its params); get returns the base64 of the bytes',
    'P2: acls/list needs MANAGE and answers {items: [{principal, permission}]}; the app SP appears under its application id; a new scope lists exactly {app SP: MANAGE}',
    'S4: granting scope ACLs needs the Premium tier; on a lower tier a scope may carry `users`, which the ACL check treats as exposed (fail closed)'
  ])
})

export type SecretScopesErrorCode = 'scope_unavailable' | 'scope_forbidden' | 'scope_not_found' | 'scope_bad_response' | 'scope_bad_request'

export class SecretScopesError extends Error {
  readonly code: SecretScopesErrorCode | string
  constructor(code: SecretScopesErrorCode | string) {
    super(`secret scopes: ${code}`)
    this.name = 'SecretScopesError'
    this.code = code
  }
}

export interface SecretScopeKey {
  key: string
  updatedAt: Date | null
}

export interface SecretScopeAcl {
  principal: string
  permission: string
}

export interface SecretScopesApi {
  /** 'exists' when the name is taken: the caller then checks the ACL to tell its own scope from a squatted one */
  createScope(scope: string): Promise<'created' | 'exists'>
  deleteScope(scope: string): Promise<'deleted' | 'absent'>
  /** metadata only (key + last updated): a scope that does not exist is scope_not_found */
  list(scope: string): Promise<SecretScopeKey[]>
  /** the value as the API returns it: base64 of the stored bytes */
  getValue(scope: string, key: string): Promise<string>
  /** writes the 32 raw bytes as bytes_value. It OVERWRITES an existing key (the API is not write-once): callers use a fresh key name every time */
  put(scope: string, key: string, bytes: Buffer): Promise<void>
  remove(scope: string, key: string): Promise<'deleted' | 'absent'>
  /** needs MANAGE on the scope */
  listAcls(scope: string): Promise<SecretScopeAcl[]>
}

export interface SecretScopesDeps {
  token?: () => Promise<string | null>
  host?: () => string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const SCOPE_RE = /^[A-Za-z0-9_.@-]{1,128}$/
const KEY_RE = /^[A-Za-z0-9_.-]{1,128}$/
const DOTS_RE = /^\.+$/

function segment(v: string, re: RegExp): string {
  if (typeof v !== 'string' || !re.test(v) || DOTS_RE.test(v)) throw new SecretScopesError('scope_bad_request')
  return v
}
const scopeName = (v: string) => segment(v, SCOPE_RE)
const keyName = (v: string) => segment(v, KEY_RE)

function codeOfStatus(status: number): SecretScopesErrorCode {
  if (status === 401 || status === 403) return 'scope_forbidden'
  if (status === 404) return 'scope_not_found'
  if (status === 429 || status >= 500) return 'scope_unavailable'
  return 'scope_bad_response'
}

function timeOf(v: unknown): Date | null {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v)
  return null
}

export function createSecretScopesApi(deps: SecretScopesDeps = {}): SecretScopesApi {
  const token = deps.token ?? appServiceToken
  const host = deps.host ?? workspaceHost
  const doFetch = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? 10_000

  /** the status, the parsed body (null when there is none) and the API's own error_code word, which is only ever compared with a fixed list: it is never put in an error */
  async function call(method: string, pathAndQuery: string, body?: unknown): Promise<{ status: number; json: unknown; errorCode: string | null }> {
    let t: string | null
    try {
      t = await token()
    } catch {
      throw new SecretScopesError('scope_unavailable')
    }
    if (!t) throw new SecretScopesError('scope_unavailable')
    let res: Response
    try {
      res = await doFetch(`${host()}${pathAndQuery}`, {
        method,
        headers: { authorization: `Bearer ${t}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch {
      throw new SecretScopesError('scope_unavailable')
    }
    let json: unknown = null
    let parsed = true
    try {
      const text = await res.text()
      json = text ? JSON.parse(text) : null
    } catch {
      parsed = false
    }
    const ok = res.status >= 200 && res.status < 300
    if (ok && !parsed) throw new SecretScopesError('scope_bad_response')
    const word = !ok && parsed && json && typeof json === 'object' ? (json as { error_code?: unknown }).error_code : null
    return { status: res.status, json, errorCode: typeof word === 'string' ? word : null }
  }
  const isOk = (r: { status: number }) => r.status >= 200 && r.status < 300
  const missing = (r: { status: number; errorCode: string | null }) => r.status === 404 || r.errorCode === 'RESOURCE_DOES_NOT_EXIST'
  // the API's own error_code decides first: a missing scope or key can come back as HTTP 400 RESOURCE_DOES_NOT_EXIST, not only 404 (checkedByT0)
  const fail = (r: { status: number; errorCode: string | null }): never => {
    throw new SecretScopesError(missing(r) ? 'scope_not_found' : codeOfStatus(r.status))
  }

  return {
    async createScope(scope) {
      const r = await call('POST', `${SECRET_SCOPES.path}/scopes/create`, { scope: scopeName(scope) })
      if (isOk(r)) return 'created'
      if (r.errorCode === 'RESOURCE_ALREADY_EXISTS') return 'exists'
      return fail(r)
    },

    async deleteScope(scope) {
      const r = await call('POST', `${SECRET_SCOPES.path}/scopes/delete`, { scope: scopeName(scope) })
      if (isOk(r)) return 'deleted'
      if (missing(r)) return 'absent'
      return fail(r)
    },

    async list(scope) {
      const qs = new URLSearchParams({ scope: scopeName(scope) })
      const r = await call('GET', `${SECRET_SCOPES.path}/list?${qs}`)
      if (!isOk(r)) return fail(r)
      const b = (r.json ?? {}) as { secrets?: unknown }
      if (b.secrets !== undefined && !Array.isArray(b.secrets)) throw new SecretScopesError('scope_bad_response')
      return ((b.secrets ?? []) as { key?: unknown; last_updated_timestamp?: unknown }[]).map((s) => {
        if (!s || typeof s.key !== 'string') throw new SecretScopesError('scope_bad_response')
        return { key: s.key, updatedAt: timeOf(s.last_updated_timestamp) }
      })
    },

    async getValue(scope, key) {
      const qs = new URLSearchParams({ scope: scopeName(scope), key: keyName(key) })
      const r = await call('GET', `${SECRET_SCOPES.path}/get?${qs}`)
      if (!isOk(r)) return fail(r)
      const v = (r.json as { value?: unknown } | null)?.value
      if (typeof v !== 'string' || !v) throw new SecretScopesError('scope_bad_response')
      return v
    },

    async put(scope, key, bytes) {
      if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new SecretScopesError('scope_bad_request')
      const r = await call('POST', `${SECRET_SCOPES.path}/put`, { scope: scopeName(scope), key: keyName(key), bytes_value: bytes.toString('base64') })
      if (!isOk(r)) fail(r)
    },

    async remove(scope, key) {
      const r = await call('POST', `${SECRET_SCOPES.path}/delete`, { scope: scopeName(scope), key: keyName(key) })
      if (isOk(r)) return 'deleted'
      if (missing(r)) return 'absent'
      return fail(r)
    },

    async listAcls(scope) {
      const qs = new URLSearchParams({ scope: scopeName(scope) })
      const r = await call('GET', `${SECRET_SCOPES.path}/acls/list?${qs}`)
      if (!isOk(r)) return fail(r)
      const b = (r.json ?? {}) as { items?: unknown }
      if (b.items !== undefined && !Array.isArray(b.items)) throw new SecretScopesError('scope_bad_response')
      return ((b.items ?? []) as { principal?: unknown; permission?: unknown }[]).map((a) => {
        if (!a || typeof a.principal !== 'string' || typeof a.permission !== 'string') throw new SecretScopesError('scope_bad_response')
        return { principal: a.principal, permission: a.permission }
      })
    }
  }
}
