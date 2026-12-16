// The multi-key ring behind AI_PRISM_TOKEN_KEYS (sched-g-t1, design-schedules-jobs.md §15.4, §15.6).
//
//   AI_PRISM_TOKEN_KEYS="k1:<base64 of 32 bytes>,k0:<base64 of 32 bytes>"
//
// The FIRST entry encrypts; every entry decrypts. Rotating a key is: put the new one first, keep the old ones, let each row be re-encrypted by its next write,
// then drop the old id. A row records the id of the key that sealed it (schedule_grants.key_id).
//
// Nothing here logs, and no error message carries the input or any part of a key: an error names a code and (for a malformed ring) the position of the entry.
const ID_RE = /^k[0-9]{1,3}$/
const B64_RE = /^[A-Za-z0-9+/]{43}=$/ // the canonical base64 of exactly 32 bytes

// token_keys_unset / token_keys_malformed: the env ring (SCHEDULES_KEY_STORE=secret_scope). key_unavailable: the UC secrets API cannot be reached and no ring is cached,
// or the schema holds no key yet (transient: retried, never the user's fault). uc_secrets_unavailable: the app cannot use UC secrets (no grant, no schema, an unreadable
// value): the admin reason of D-7 (server/tokenKeyStore.ts).
export type TokenKeysErrorCode = 'token_keys_unset' | 'token_keys_malformed' | 'key_unavailable' | 'uc_secrets_unavailable'

export class TokenKeysError extends Error {
  readonly code: TokenKeysErrorCode
  constructor(code: TokenKeysErrorCode, message: string) {
    super(message)
    this.name = 'TokenKeysError'
    this.code = code
  }
}

export interface TokenKeyRing {
  /** The id of the key that encrypts. */
  readonly primaryId: string
  /**
   * The key that encrypts (a copy: the ring cannot be altered through it). Throws key_unavailable on a DECRYPT-ONLY ring: a ring served from a stale cache
   * (the latest read of the key store failed) may hold a key that was retired since, so it must never seal a new row.
   */
  readonly primary: Buffer
  /** false for a decrypt-only ring */
  readonly canEncrypt: boolean
  /**
   * true when every seal under this ring must pass the database fence (schedule_token_keys: the sealing key's row exists and is not retired, checked in the
   * sealing transaction): the UC-secrets ring. The env ring has no rows to fence on.
   */
  readonly fenced: boolean
  /** The same keys, for decrypting only. */
  decryptOnly(): TokenKeyRing
  /** The key of an id, or undefined when the ring does not hold it. */
  get(id: string): Buffer | undefined
  /** Every id, the primary first. */
  ids(): string[]
}

const malformed = (n: number, why: string) => new TokenKeysError('token_keys_malformed', `AI_PRISM_TOKEN_KEYS is malformed (entry ${n}: ${why}); expected "k1:<base64 of 32 bytes>,k0:<base64 of 32 bytes>"`)

/** A ring from keys a store already holds: `primaryId` encrypts (it need not be the first), every key decrypts. Checks what parseTokenKeys checks. */
export function buildTokenKeyRing(entries: { id: string; key: Buffer }[], primaryId: string, o: { canEncrypt?: boolean; fenced?: boolean } = {}): TokenKeyRing {
  const keys = new Map<string, Buffer>()
  const seen = new Set<string>()
  entries.forEach((e, i) => {
    const n = i + 1
    if (!ID_RE.test(e.id)) throw malformed(n, 'bad id')
    if (keys.has(e.id)) throw malformed(n, 'duplicate id')
    if (!Buffer.isBuffer(e.key) || e.key.length !== 32) throw malformed(n, 'the key is not 32 bytes')
    const hex = e.key.toString('hex')
    if (seen.has(hex)) throw malformed(n, 'the same key under two ids')
    seen.add(hex)
    keys.set(e.id, Buffer.from(e.key))
  })
  if (!keys.has(primaryId)) throw malformed(0, 'the primary is not in the ring')
  const order = [primaryId, ...[...keys.keys()].filter((id) => id !== primaryId)]
  const canEncrypt = o.canEncrypt !== false
  const fenced = o.fenced === true
  const ring: TokenKeyRing = {
    primaryId,
    get primary() {
      if (!canEncrypt) throw new TokenKeysError('key_unavailable', 'the token key ring is read-only until the key store answers again')
      return Buffer.from(keys.get(primaryId)!)
    },
    canEncrypt,
    fenced,
    decryptOnly: () => (canEncrypt ? buildTokenKeyRing(entries, primaryId, { canEncrypt: false, fenced }) : ring),
    get: (id) => {
      const k = keys.get(id)
      return k ? Buffer.from(k) : undefined
    },
    ids: () => [...order]
  }
  return ring
}

export function parseTokenKeys(raw: string | undefined | null): TokenKeyRing {
  const text = String(raw ?? '').trim()
  if (!text) throw new TokenKeysError('token_keys_unset', 'AI_PRISM_TOKEN_KEYS is not set')
  const entries: { id: string; key: Buffer }[] = []
  text.split(',').forEach((part, i) => {
    const n = i + 1
    const entry = part.trim()
    if (!entry) throw malformed(n, 'empty')
    const bits = entry.split(':')
    if (bits.length !== 2) throw malformed(n, 'not id:key')
    const [id, b64] = bits as [string, string]
    if (!ID_RE.test(id)) throw malformed(n, 'bad id')
    if (!B64_RE.test(b64)) throw malformed(n, 'the key is not the base64 of 32 bytes')
    entries.push({ id, key: Buffer.from(b64, 'base64') })
  })
  return buildTokenKeyRing(entries, entries[0]!.id)
}

export function tokenKeysFromEnv(env: Record<string, string | undefined> = process.env): TokenKeyRing {
  return parseTokenKeys(env.AI_PRISM_TOKEN_KEYS)
}
