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

export type TokenKeysErrorCode = 'token_keys_unset' | 'token_keys_malformed'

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
  /** The key that encrypts (a copy: the ring cannot be altered through it). */
  readonly primary: Buffer
  /** The key of an id, or undefined when the ring does not hold it. */
  get(id: string): Buffer | undefined
  /** Every id, the primary first. */
  ids(): string[]
}

const malformed = (n: number, why: string) => new TokenKeysError('token_keys_malformed', `AI_PRISM_TOKEN_KEYS is malformed (entry ${n}: ${why}); expected "k1:<base64 of 32 bytes>,k0:<base64 of 32 bytes>"`)

export function parseTokenKeys(raw: string | undefined | null): TokenKeyRing {
  const text = String(raw ?? '').trim()
  if (!text) throw new TokenKeysError('token_keys_unset', 'AI_PRISM_TOKEN_KEYS is not set')
  const keys = new Map<string, Buffer>()
  const seen = new Set<string>()
  text.split(',').forEach((part, i) => {
    const n = i + 1
    const entry = part.trim()
    if (!entry) throw malformed(n, 'empty')
    const bits = entry.split(':')
    if (bits.length !== 2) throw malformed(n, 'not id:key')
    const [id, b64] = bits as [string, string]
    if (!ID_RE.test(id)) throw malformed(n, 'bad id')
    if (keys.has(id)) throw malformed(n, 'duplicate id')
    if (!B64_RE.test(b64)) throw malformed(n, 'the key is not the base64 of 32 bytes')
    const key = Buffer.from(b64, 'base64')
    if (key.length !== 32) throw malformed(n, 'the key is not 32 bytes')
    const hex = key.toString('hex')
    if (seen.has(hex)) throw malformed(n, 'the same key under two ids')
    seen.add(hex)
    keys.set(id, key)
  })
  const order = [...keys.keys()]
  const primaryId = order[0]!
  return {
    primaryId,
    get primary() {
      return Buffer.from(keys.get(primaryId)!)
    },
    get: (id) => {
      const k = keys.get(id)
      return k ? Buffer.from(k) : undefined
    },
    ids: () => [...order]
  }
}

export function tokenKeysFromEnv(env: Record<string, string | undefined> = process.env): TokenKeyRing {
  return parseTokenKeys(env.AI_PRISM_TOKEN_KEYS)
}
