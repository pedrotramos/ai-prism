// Admission control for multipart uploads (security C-04).
//
// Multer's memory storage buffers every file, and its own limits are per file
// (80 MiB x 10 for the chat). Nothing capped the BYTES of one request, or how
// many requests parse at once, so a few concurrent near-limit uploads could
// exhaust the process. Three bounds, all enforced while the body streams:
//   - a per-request byte cap, derived per route from that route's own multer
//     limits (files x fileSize + multipart overhead: requestCapFor), so no
//     documented upload is refused; UPLOAD_MAX_REQUEST_MB can only lower it. A
//     declared Content-Length above it is refused (413 request_too_large) before
//     a byte is read; an undeclared (chunked) or understated body is counted and
//     the request is cut the moment it passes the cap;
//   - a per-user cap on uploads being parsed at once (503 + Retry-After);
//   - a process-wide budget of upload bytes held in memory (503 + Retry-After):
//     a request reserves its declared size (the route cap when undeclared) up
//     front, shrinks it to what it really carried once parsed, and gives it back
//     when the response closes (the buffers live until the turn ends). A request
//     is ALWAYS admitted when nothing else is in flight, even if it alone exceeds
//     the budget (a max-size chat upload must be able to succeed); the budget
//     only decides who waits while another upload holds the memory.
// Limits are per app instance (state is in process memory), like the rate limits.
//   UPLOAD_MAX_REQUEST_MB (default: the route's own cap), UPLOAD_MAX_INFLIGHT_MB (default 640),
//   UPLOAD_MAX_PARSING_PER_USER (default 3). Not a positive integer = the default.
import type { Request, Response, NextFunction } from 'express'
import { rateLimitKey } from './rateLimit.ts'

const MiB = 1024 * 1024
const RETRY_AFTER_SEC = 5
const DISCARD_GRACE_MS = 5000

export interface UploadLimits {
  maxRequestBytes: number
  maxInflightBytes: number
  maxParsingPerUser: number
}

function posInt(raw: unknown, dflt: number): number {
  const n = Number(String(raw ?? '').trim())
  return String(raw ?? '').trim() !== '' && Number.isInteger(n) && n > 0 ? n : dflt
}

/** A route's request cap from its multer limits: every file at its size limit, plus room for the form fields and framing. */
export function requestCapFor(multerLimits: { fileSize: number; files: number }): number {
  return multerLimits.files * (multerLimits.fileSize + 4096) + 1 * MiB
}

export function uploadLimits(env: NodeJS.ProcessEnv = process.env): UploadLimits {
  return {
    maxRequestBytes: posInt(env.UPLOAD_MAX_REQUEST_MB, Infinity) * MiB,
    maxInflightBytes: posInt(env.UPLOAD_MAX_INFLIGHT_MB, 640) * MiB,
    maxParsingPerUser: posInt(env.UPLOAD_MAX_PARSING_PER_USER, 3),
  }
}

export interface UploadBudget {
  readonly limits: UploadLimits
  /** Bytes currently reserved across all requests. */
  inflightBytes(): number
  parsing(key: string): number
  /** Admits a request that declares `bytes` (null = undeclared); returns its ticket or the refusal. */
  admit(key: string, declared: number | null, routeCap?: number): { ok: true; ticket: UploadTicket } | { ok: false; status: 413 | 503; code: string }
}

export interface UploadTicket {
  /** Counts `n` more received bytes; false = the request must be cut, with the status/code to answer. */
  receive(n: number): { ok: true } | { ok: false; status: 413 | 503; code: string }
  /** Parsing is over: free the per-user slot and shrink the reservation to the bytes received. */
  parsed(): void
  /** The request is over (response closed): free whatever is still held. Idempotent. */
  release(): void
  readonly received: number
}

export function createUploadBudget(limits: UploadLimits = uploadLimits()): UploadBudget {
  let inflight = 0
  const parsingByUser = new Map<string, number>()
  const parsingOf = (key: string) => parsingByUser.get(key) ?? 0
  return {
    limits,
    inflightBytes: () => inflight,
    parsing: parsingOf,
    admit(key, declared, routeCap = Infinity) {
      const cap = Math.min(limits.maxRequestBytes, routeCap)
      if (declared !== null && declared > cap) return { ok: false, status: 413, code: 'request_too_large' }
      if (parsingOf(key) >= limits.maxParsingPerUser) return { ok: false, status: 503, code: 'upload_busy' }
      let reserved = declared ?? (Number.isFinite(cap) ? cap : 0)
      // idle server: always admitted, whatever the size (the per-request cap is the bound)
      if (inflight > 0 && inflight + reserved > limits.maxInflightBytes) return { ok: false, status: 503, code: 'upload_busy' }
      inflight += reserved
      parsingByUser.set(key, parsingOf(key) + 1)
      let received = 0
      let slot = true
      let live = true
      const freeSlot = () => {
        if (!slot) return
        slot = false
        const n = parsingOf(key) - 1
        if (n > 0) parsingByUser.set(key, n)
        else parsingByUser.delete(key)
      }
      const ticket: UploadTicket = {
        get received() {
          return received
        },
        receive(n) {
          if (!live) return { ok: true }
          received += n
          if (received > cap) return { ok: false, status: 413, code: 'request_too_large' }
          if (received > reserved) {
            // understated or undeclared length: grow the reservation, against the process budget (the sole request is never refused)
            const extra = received - reserved
            if (inflight > reserved && inflight + extra > limits.maxInflightBytes) return { ok: false, status: 503, code: 'upload_busy' }
            inflight += extra
            reserved = received
          }
          return { ok: true }
        },
        parsed() {
          if (!live) return
          freeSlot()
          if (received < reserved) {
            inflight -= reserved - received
            reserved = received
          }
        },
        release() {
          if (!live) return
          live = false
          freeSlot()
          inflight -= reserved
          reserved = 0
        },
      }
      return { ok: true, ticket }
    },
  }
}

type Handler = (req: Request, res: Response, cb: (err?: unknown) => void) => void

/** Wraps a multer handler (`upload.array('files')`) with the admission control above. */
export function guardUpload(handler: Handler, budget: UploadBudget, routeLimits?: { fileSize: number; files: number }): (req: Request, res: Response, next: (err?: unknown) => void) => void {
  return function uploadGuard(req, res, next) {
    if (!/^multipart\/form-data/i.test(String(req.headers['content-type'] || ''))) return handler(req, res, next)
    const routeCap = routeLimits ? requestCapFor(routeLimits) : Infinity
    const lenHeader = req.headers['content-length']
    const declared = lenHeader !== undefined && /^\d+$/.test(String(lenHeader)) ? Number(lenHeader) : null
    const admitted = budget.admit(rateLimitKey(req), declared, routeCap)
    if (!admitted.ok) return refuse(req, res, admitted.status, admitted.code)
    const { ticket } = admitted
    let cut = false
    res.once('close', () => ticket.release())
    const onData = (chunk: Buffer) => {
      if (cut) return
      const r = ticket.receive(chunk.length)
      if (r.ok) return
      cut = true
      req.off('data', onData)
      refuse(req, res, r.status, r.code)
    }
    req.on('data', onData)
    handler(req, res, (err) => {
      req.off('data', onData)
      // the request was cut: the answer is already sent; multer's "unexpected end" is not another one
      if (cut) return
      ticket.parsed()
      next(err)
    })
  }
}

function refuse(req: Request, res: Response, status: number, code: string) {
  if (res.headersSent) return
  if (status === 503) res.setHeader('Retry-After', String(RETRY_AFTER_SEC))
  res.status(status).json({ error: code, code, ...(status === 503 ? { retryAfter: RETRY_AFTER_SEC } : {}) })
  // nothing more is parsed or buffered: the rest of the body is read and discarded for a short grace, so the client
  // can read the answer instead of a connection reset, then the socket is cut
  req.unpipe()
  req.resume()
  const cutter = setTimeout(() => req.destroy(), DISCARD_GRACE_MS)
  cutter.unref()
  req.once('close', () => clearTimeout(cutter))
}

export const uploadBudget = createUploadBudget()
