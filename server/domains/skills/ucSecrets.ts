// The Unity Catalog secrets REST client of the key ring (sched-g-t1, design-schedules-jobs.md §15.15.4; F9, F10).
//
// A UC secret is not an app resource (F10): the app reads and writes its own key secrets through the REST API with its OWN service principal token,
// which the platform provides and rotates (server/db.ts appServiceToken). Nobody on the customer side ever handles that token.
//
// What this file does not do: it never logs, and an error carries a FIXED CODE and a fixed message: never the response body (it may echo a secret
// value), the token, the request body or the URL. The wire shape below is documented behaviour that T0 has not yet confirmed on a live metastore:
// every assumption is in UC_SECRETS, in one place, and goes into the PR body under "Checked by T0".
import { appServiceToken } from '../../db/pool.ts'
import { workspaceHost } from '../../authz.ts'

/** The assumptions about the UC secrets REST API (T0 Q-n: the create / read / update / delete shape and the owner semantics; Q-o: what the audit row names). */
export const UC_SECRETS = Object.freeze({
  /** under the workspace host, GA per the docs (F9) */
  path: '/api/2.1/unity-catalog/secrets',
  /** list: GET ?catalog_name&schema_name -> { secrets: [{ name, create_time }], next_page_token? }; get: GET /<catalog>.<schema>.<name>?include_value=true -> { effective_value }
   *  create: POST { name, catalog_name, schema_name, value, comment, expire_time } (409 = already exists); delete: DELETE /<full name> (404 = absent) */
  checkedByT0: Object.freeze([
    'Q-n: list / get(include_value=true -> effective_value) / create / delete exist at /api/2.1/unity-catalog/secrets with these field names',
    'Q-n: the creator (the app SP, with only USE CATALOG + USE SCHEMA + CREATE SECRET) owns what it creates, so it can read, update and delete it',
    'Q-n: a list entry carries `name`; `create_time` (epoch ms or ISO) is read but NOT relied on: it never decides which key encrypts or when one is retired (the database fence does)',
    'Q-n: a second create of a name answers 409 (RESOURCE_ALREADY_EXISTS); a delete of an absent name answers 404',
    'Q-o: system.access.audit records getSecret with the secret named in request_params (the key is pinned by the audit query in the docs)'
  ])
})

export type UcSecretsErrorCode = 'uc_unavailable' | 'uc_forbidden' | 'uc_not_found' | 'uc_bad_response' | 'uc_bad_request'

export class UcSecretsError extends Error {
  readonly code: UcSecretsErrorCode | string
  constructor(code: UcSecretsErrorCode | string) {
    super(`unity catalog secrets: ${code}`)
    this.name = 'UcSecretsError'
    this.code = code
  }
}

export interface UcSecretEntry {
  name: string
  createdAt: Date | null
}

export interface UcSecretsApi {
  list(catalog: string, schema: string): Promise<UcSecretEntry[]>
  /** the value, base64 as the app wrote it (uc_not_found when the secret is gone) */
  getValue(catalog: string, schema: string, name: string): Promise<string>
  /** 'exists' when the name is taken (a racing replica): never an error */
  create(catalog: string, schema: string, name: string, value: string, o: { comment: string; expireTime: Date }): Promise<'created' | 'exists'>
  /** 'absent' when it was already gone */
  remove(catalog: string, schema: string, name: string): Promise<'deleted' | 'absent'>
}

export interface UcSecretsDeps {
  token?: () => Promise<string | null>
  host?: () => string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

const SEGMENT_RE = /^[A-Za-z0-9_]{1,255}$/
const MAX_PAGES = 20

function segment(v: string): string {
  if (typeof v !== 'string' || !SEGMENT_RE.test(v)) throw new UcSecretsError('uc_bad_request')
  return v
}

function codeOfStatus(status: number): UcSecretsErrorCode {
  if (status === 401 || status === 403) return 'uc_forbidden'
  if (status === 404) return 'uc_not_found'
  if (status === 429 || status >= 500) return 'uc_unavailable'
  return 'uc_bad_response'
}

function timeOf(v: unknown): Date | null {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v)
  if (typeof v === 'string' && v) {
    const d = new Date(v)
    return Number.isFinite(d.getTime()) ? d : null
  }
  return null
}

export function createUcSecretsApi(deps: UcSecretsDeps = {}): UcSecretsApi {
  const token = deps.token ?? appServiceToken
  const host = deps.host ?? workspaceHost
  const doFetch = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? 10_000

  async function call(method: string, pathAndQuery: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let t: string | null
    try {
      t = await token()
    } catch {
      throw new UcSecretsError('uc_unavailable')
    }
    if (!t) throw new UcSecretsError('uc_unavailable')
    let res: Response
    try {
      res = await doFetch(`${host()}${pathAndQuery}`, {
        method,
        headers: { authorization: `Bearer ${t}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch {
      throw new UcSecretsError('uc_unavailable')
    }
    let json: unknown = null
    let parsed = true
    try {
      const text = await res.text()
      json = text ? JSON.parse(text) : null
    } catch {
      parsed = false
    }
    // a 2xx whose body is not JSON is a bad response; an error status keeps its status code whatever the body
    if (res.status >= 200 && res.status < 300 && !parsed) throw new UcSecretsError('uc_bad_response')
    return { status: res.status, json }
  }
  const full = (catalog: string, schema: string, name: string) => encodeURIComponent(`${segment(catalog)}.${segment(schema)}.${segment(name)}`)

  return {
    async list(catalog, schema) {
      const out: UcSecretEntry[] = []
      let page: string | null = null
      for (let i = 0; i < MAX_PAGES; i++) {
        const qs = new URLSearchParams({ catalog_name: segment(catalog), schema_name: segment(schema) })
        if (page) qs.set('page_token', page)
        const r = await call('GET', `${UC_SECRETS.path}?${qs}`)
        if (r.status < 200 || r.status >= 300) throw new UcSecretsError(codeOfStatus(r.status))
        const b = (r.json ?? {}) as { secrets?: unknown; next_page_token?: unknown }
        if (b.secrets !== undefined && !Array.isArray(b.secrets)) throw new UcSecretsError('uc_bad_response')
        for (const s of (b.secrets ?? []) as { name?: unknown; create_time?: unknown }[]) {
          if (!s || typeof s.name !== 'string') throw new UcSecretsError('uc_bad_response')
          out.push({ name: s.name, createdAt: timeOf(s.create_time) })
        }
        page = typeof b.next_page_token === 'string' && b.next_page_token ? b.next_page_token : null
        if (!page) return out
      }
      throw new UcSecretsError('uc_bad_response')
    },

    async getValue(catalog, schema, name) {
      const r = await call('GET', `${UC_SECRETS.path}/${full(catalog, schema, name)}?include_value=true`)
      if (r.status < 200 || r.status >= 300) throw new UcSecretsError(codeOfStatus(r.status))
      const v = (r.json as { effective_value?: unknown } | null)?.effective_value
      if (typeof v !== 'string' || !v) throw new UcSecretsError('uc_bad_response')
      return v
    },

    async create(catalog, schema, name, value, o) {
      const r = await call('POST', UC_SECRETS.path, {
        name: segment(name),
        catalog_name: segment(catalog),
        schema_name: segment(schema),
        value,
        comment: o.comment,
        expire_time: o.expireTime.toISOString()
      })
      if (r.status === 409) return 'exists'
      if (r.status < 200 || r.status >= 300) throw new UcSecretsError(codeOfStatus(r.status))
      return 'created'
    },

    async remove(catalog, schema, name) {
      const r = await call('DELETE', `${UC_SECRETS.path}/${full(catalog, schema, name)}`)
      if (r.status === 404) return 'absent'
      if (r.status < 200 || r.status >= 300) throw new UcSecretsError(codeOfStatus(r.status))
      return 'deleted'
    }
  }
}
