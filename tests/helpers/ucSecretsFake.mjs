// An in-memory fake of the Unity Catalog secrets API as server/domains/skills/ucSecrets.ts exposes it (UcSecretsApi): list / getValue / create / remove, nothing real.
// Every call is recorded in `calls` (op, name) in order, so a test can assert "the successor was created before the predecessor was deleted".
// Failures are injected per operation: failOn('create', 'uc_unavailable') makes the next create throw that code (times = how many calls).
// The error is the real UcSecretsError class, so code under test sees what the real client throws.
import { UcSecretsError } from '../../server/domains/skills/ucSecrets.ts'

/**
 * @param {{ now?: () => Date, initial?: { name: string, value: string, createdAt?: Date | null }[] }} [cfg]
 */
export function createFakeUcSecrets(cfg = {}) {
  const now = cfg.now ?? (() => new Date())
  /** @type {Map<string, { value: string, createdAt: Date, comment: string | null, expireTime: Date | null }>} */
  const store = new Map()
  /** @type {{ op: string, name?: string }[]} */
  const calls = []
  /** @type {{ op: string, code: string, times: number }[]} */
  const failures = []
  // createdAt: null = a list entry with no create_time (T0 Q-n: the field may be absent); undefined = now
  for (const s of cfg.initial ?? []) store.set(s.name, { value: s.value, createdAt: s.createdAt === undefined ? now() : s.createdAt, comment: null, expireTime: null })

  const check = (op) => {
    const f = failures.find((x) => x.op === op && x.times > 0)
    if (f) {
      f.times--
      throw new UcSecretsError(f.code)
    }
  }
  const api = {
    /**
     * @param {string} [_catalog]
     * @param {string} [_schema]
     * @returns {Promise<{ name: string, createdAt: Date | null }[]>}
     */
    async list(_catalog, _schema) {
      calls.push({ op: 'list' })
      check('list')
      return [...store.entries()].map(([name, s]) => ({ name, createdAt: s.createdAt }))
    },
    async getValue(_catalog, _schema, name) {
      calls.push({ op: 'get', name })
      check('get')
      const s = store.get(name)
      if (!s) throw new UcSecretsError('uc_not_found')
      return s.value
    },
    async create(_catalog, _schema, name, value, o) {
      calls.push({ op: 'create', name })
      check('create')
      if (store.has(name)) return 'exists'
      store.set(name, { value, createdAt: now(), comment: o?.comment ?? null, expireTime: o?.expireTime ?? null })
      return 'created'
    },
    async remove(_catalog, _schema, name) {
      calls.push({ op: 'remove', name })
      check('remove')
      return store.delete(name) ? 'deleted' : 'absent'
    }
  }
  return {
    api,
    store,
    calls,
    /** the names of the calls of one op, in order */
    names: (op) => calls.filter((c) => c.op === op).map((c) => c.name),
    count: (op) => calls.filter((c) => c.op === op).length,
    failOn: (op, code, times = 1) => failures.push({ op, code, times }),
    reset: () => (calls.length = 0)
  }
}
