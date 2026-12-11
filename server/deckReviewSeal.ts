// The review summary a deck block may carry (`review`, with its `reviewSeal`). The summary reaches the commit inside a fence of the answer, and a fence can be
// written by the model (or steered by an attachment): without a proof, "a visual review passed" would be a claim anyone could stage. The server seals what it
// computed with an HMAC under a per-process random key and the block sanitizer keeps a `review` only when the seal opens. A turn is sealed and committed in the
// same process, so no shared key is needed. The summary is counts only (no slide text).
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export type ReviewMode = 'off' | 'lint' | 'full'
export interface DeckReviewSummary {
  checked: number
  fixed: number
  issues: number
  skipped: number
  remaining: Record<string, number>
  mode: ReviewMode
}

const KEY = randomBytes(32)
const FIELDS = ['checked', 'fixed', 'issues', 'skipped'] as const
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : null)

/** The summary in its canonical shape (fixed key order, only what the type names), or null when it is not one. */
function normalize(raw: unknown): DeckReviewSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of FIELDS) {
    const n = count(r[k])
    if (n === null) return null
    out[k] = n
  }
  const remaining: Record<string, number> = {}
  if (!r.remaining || typeof r.remaining !== 'object') return null
  for (const k of Object.keys(r.remaining as object).sort()) {
    const n = count((r.remaining as Record<string, unknown>)[k])
    if (n === null || !/^[a-z_]{1,40}$/.test(k)) return null
    remaining[k] = n
  }
  out.remaining = remaining
  if (r.mode !== 'off' && r.mode !== 'lint' && r.mode !== 'full') return null
  out.mode = r.mode
  return out as unknown as DeckReviewSummary
}

const macOf = (s: DeckReviewSummary): string => createHmac('sha256', KEY).update(JSON.stringify(s)).digest('hex')

export function sealReview(summary: DeckReviewSummary): { review: DeckReviewSummary; reviewSeal: string } {
  const review = normalize(summary)
  if (!review) throw new TypeError('sealReview: not a review summary')
  return { review, reviewSeal: macOf(review) }
}

/** The summary of a block (`{review, reviewSeal}`) when the seal is ours, else null. */
export function openReview(raw: unknown): DeckReviewSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  const review = normalize(b.review)
  if (!review || typeof b.reviewSeal !== 'string' || !/^[0-9a-f]{64}$/.test(b.reviewSeal)) return null
  const want = Buffer.from(macOf(review), 'hex')
  const got = Buffer.from(b.reviewSeal, 'hex')
  return got.length === want.length && timingSafeEqual(got, want) ? review : null
}
