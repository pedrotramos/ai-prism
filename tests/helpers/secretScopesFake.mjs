// An in-memory fake of the workspace secrets API as server/secretScopes.ts exposes it (SecretScopesApi), nothing real. It mirrors what the docs say (design §15.20.1):
//   - createScope without initial_manage_principal gives MANAGE to the CALLER (the app SP) and nothing to anyone else; an existing name answers 'exists' (S1)
//   - put OVERWRITES an existing key (S3: it is not write-once), so a test that races two writers sees a clobbered value if the app were to reuse a name
//   - listAcls needs MANAGE on the scope: a caller without it gets scope_forbidden (a squatted scope looks exactly like this)
//   - list is metadata only (key + last_updated), get returns the base64 of the stored bytes (S2)
// Every call is recorded in `calls` (op, scope, key); failures and gates are injected per operation. The error is the real SecretScopesError class.
import { SecretScopesError } from '../../server/secretScopes.ts'

/**
 * @param {{ now?: () => Date, principal?: string }} [cfg]  principal = the caller's identity (the app SP's application id)
 */
export function createFakeSecretScopes(cfg = {}) {
  const now = cfg.now ?? (() => new Date())
  const principal = cfg.principal ?? 'sp-app-0000'
  /** @type {Map<string, { acls: { principal: string, permission: string }[], keys: Map<string, { bytes: Buffer, updatedAt: Date }> }>} */
  const scopes = new Map()
  /** @type {{ op: string, scope?: string, key?: string }[]} */
  const calls = []
  /** @type {{ op: string, code: string, times: number }[]} */
  const failures = []
  /** @type {Record<string, (c: { scope: string, key?: string }) => Promise<void>>} */
  const gates = {}
  const check = (op) => {
    const f = failures.find((x) => x.op === op && x.times > 0)
    if (f) {
      f.times--
      throw new SecretScopesError(f.code)
    }
  }
  const must = (scope) => {
    const s = scopes.get(scope.toLowerCase())
    if (!s) throw new SecretScopesError('scope_not_found')
    return s
  }
  const api = {
    async createScope(scope) {
      calls.push({ op: 'createScope', scope })
      check('createScope')
      if (scopes.has(scope.toLowerCase())) return 'exists'
      scopes.set(scope.toLowerCase(), { acls: [{ principal, permission: 'MANAGE' }], keys: new Map() })
      return 'created'
    },
    async deleteScope(scope) {
      calls.push({ op: 'deleteScope', scope })
      check('deleteScope')
      return scopes.delete(scope.toLowerCase()) ? 'deleted' : 'absent'
    },
    async list(scope) {
      calls.push({ op: 'list', scope })
      check('list')
      return [...must(scope).keys.entries()].map(([key, v]) => ({ key, updatedAt: v.updatedAt }))
    },
    async getValue(scope, key) {
      calls.push({ op: 'get', scope, key })
      check('get')
      const k = must(scope).keys.get(key)
      if (!k) throw new SecretScopesError('scope_not_found')
      return k.bytes.toString('base64')
    },
    async put(scope, key, bytes) {
      calls.push({ op: 'put', scope, key })
      if (gates.put) await gates.put({ scope, key })
      check('put')
      must(scope).keys.set(key, { bytes: Buffer.from(bytes), updatedAt: now() }) // OVERWRITES
    },
    async remove(scope, key) {
      calls.push({ op: 'remove', scope, key })
      check('remove')
      return must(scope).keys.delete(key) ? 'deleted' : 'absent'
    },
    async listAcls(scope) {
      calls.push({ op: 'listAcls', scope })
      check('listAcls')
      const s = must(scope)
      if (!s.acls.some((a) => a.principal.toLowerCase() === principal.toLowerCase() && a.permission === 'MANAGE')) throw new SecretScopesError('scope_forbidden')
      return s.acls.map((a) => ({ ...a }))
    }
  }
  return {
    api,
    scopes,
    calls,
    principal,
    count: (op) => calls.filter((c) => c.op === op).length,
    ops: () => calls.map((c) => `${c.op}${c.key ? `:${c.key}` : ''}`),
    keysOf: (scope) => [...(scopes.get(scope.toLowerCase())?.keys.keys() ?? [])].sort(),
    valueOf: (scope, key) => scopes.get(scope.toLowerCase())?.keys.get(key)?.bytes.toString('base64') ?? null,
    /** a scope somebody else created first (the name is squatted): the app has no ACL on it */
    squat: (scope, acls = [{ principal: 'someone-else', permission: 'MANAGE' }]) => scopes.set(scope.toLowerCase(), { acls, keys: new Map() }),
    /** another principal gets an ACL on the scope (e.g. the group `users` on a non-Premium workspace) */
    addAcl: (scope, who, permission = 'READ') => must(scope).acls.push({ principal: who, permission }),
    failOn: (op, code, times = 1) => failures.push({ op, code, times }),
    /** an async hook that runs at the start of a put (a racing leader's interleaving point) */
    gate: (op, fn) => (gates[op] = fn),
    reset: () => (calls.length = 0)
  }
}
