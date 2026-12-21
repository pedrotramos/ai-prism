// The offline grant, client side (sched-g-t5, design-schedules-jobs.md §15.4, §15.5, §15.8, §15.15, §15.16). Pure: no fetch and no React here. It decides which of the user's
// states a GET /api/schedules/grant answer means, builds the start URL, and waits for the small window's answer (BroadcastChannel first, localStorage as the fallback, a
// closed window as "not finished"). The clock, the channel and the storage are injected, so the tests count messages, not wall time.
//
// The window page is the server's (server/domains/schedules/routes/schedulesGrant.ts): it posts {type, tabId, ok, code} on BroadcastChannel('aiprism-grant') and writes
// localStorage['aiprism-grant-result'] = {tabId, ok, code, at}. `code` is always a fixed word from a fixed set; nothing the platform said ever reaches this file.
import type { GrantView } from '../../../shared/schedulesOauth.ts'

export const GRANT_CHANNEL = 'aiprism-grant'
export const GRANT_RESULT_KEY = 'aiprism-grant-result'
/** the same allowlist the server applies to `return` and `tab` */
const RETURN_RE = /^#\/[a-z0-9/_-]{0,64}$/
const CODE_RE = /^[a-z_]{1,48}$/

/** Codes that mean "her grant is over and one click renews it". Anything else on an invalid grant is read as one of these too (fail toward the one-click fix). */
export const RENEW_CODES: ReadonlySet<string> = new Set(['grant_expired', 'grant_revoked', 'grant_undecryptable', 'grant_scope_invalid', 'grant_identity_mismatch', 'not_authorized'])
/** Codes about the person, not the grant: she cannot see the app (or is gone), so there is no banner for her. The administrator's list shows them. */
const QUIET_CODES: ReadonlySet<string> = new Set(['owner_inactive', 'app_access_revoked'])
/** Codes of a moment, not of her grant: the next slot tries again, so she is told nothing. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(['token_endpoint_unavailable', 'key_unavailable', 'lease_lost'])

export type GrantUi =
  | { kind: 'feature_off' }
  | { kind: 'admin_off' }
  /** no integration (or it was removed): the administrator's to fix. The user's page is disabled with the D63 hover and nothing blames her. */
  | { kind: 'not_configured' }
  | { kind: 'unavailable' }
  | { kind: 'none' }
  | { kind: 'active' }
  /** the last EXPIRING_BANNER_DAYS of a KNOWN session end (D-6′: 365 days from the authorization, measured by the app); no date, no banner */
  | { kind: 'expiring'; days: number; until: string }
  | { kind: 'invalid'; code: string }
  | { kind: 'quiet'; code: string }

export interface FetchFailure {
  status?: number
  code?: string
}

const DAY_MS = 86_400_000
/** D-6′ (design §15.19.2): the banner shows in the last 30 days of the 365. The client measures it from the date itself, so the server's own window never decides. */
export const EXPIRING_BANNER_DAYS = 30

export function classifyGrant(view: GrantView | null, failure?: FetchFailure, now: number = Date.now()): GrantUi {
  if (!view) return failure?.status === 404 && failure.code === 'schedules_disabled' ? { kind: 'feature_off' } : { kind: 'unavailable' }
  // an off capability wins over whatever state a stale row still says
  if (view.capability === 'feature_off') return { kind: 'feature_off' }
  if (view.capability === 'admin_off') return { kind: 'admin_off' }
  if (view.capability === 'not_configured') return { kind: 'not_configured' }
  if (view.state === 'none') return { kind: 'none' }
  if (view.state === 'invalid') {
    const code = typeof view.code === 'string' ? view.code : 'grant_expired'
    if (code === 'oauth_not_configured') return { kind: 'not_configured' }
    if (TRANSIENT_CODES.has(code)) return { kind: 'active' }
    if (QUIET_CODES.has(code)) return { kind: 'quiet', code }
    return { kind: 'invalid', code: RENEW_CODES.has(code) ? code : 'grant_expired' }
  }
  // `expiring` and `active` both run until the date: the banner is a function of the date alone
  const end = view.sessionExpiresAt ? Date.parse(view.sessionExpiresAt) : NaN
  // at or past the end the grant is over, whatever state the server still reports: the existing expired/renew banner applies (§15.19.2). The end itself counts as expired.
  if (Number.isFinite(end) && end <= now) return { kind: 'invalid', code: 'grant_expired' }
  if (Number.isFinite(end) && end - now <= EXPIRING_BANNER_DAYS * DAY_MS) return { kind: 'expiring', days: Math.max(1, Math.ceil((end - now) / DAY_MS)), until: view.sessionExpiresAt! }
  return { kind: 'active' }
}

/** What the user can do with her authorization right now (the buttons the card and the page offer). */
export const needsAuthorization = (ui: GrantUi | null): boolean => ui?.kind === 'none' || ui?.kind === 'invalid'

/**
 * Is her authorization still UNKNOWN (the first read is in flight, or it failed)? A click in that state must open the window anyway: the browser allows it only inside the
 * click, and a click that skips it cannot be recovered once the answer arrives. If the answer turns out to be "active", the caller closes the window again.
 */
export const authorizationUnknown = (ui: GrantUi | null): boolean => ui === null || ui.kind === 'unavailable'

/** A hash route the server accepts as `return`; anything else is '#/'. */
export const returnHash = (h: string | null | undefined): string => (typeof h === 'string' && RETURN_RE.test(h) ? h : '#/')

export function newTabId(): string {
  const b = new Uint8Array(12)
  globalThis.crypto.getRandomValues(b)
  let s = ''
  for (const x of b) s += String.fromCharCode(x)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function grantStartUrl(o: { mode: 'popup' | 'redirect'; returnTo?: string; tabId?: string }): string {
  const q = new URLSearchParams({ mode: o.mode })
  if (o.returnTo && RETURN_RE.test(o.returnTo)) q.set('return', o.returnTo)
  if (o.tabId) q.set('tab', o.tabId)
  return `/api/schedules/grant/start?${q.toString()}`
}

export interface GrantResult {
  ok: boolean
  code: string | null
}

/** One answer from the window, accepted only for this tab and only in the fixed shape; the code is a fixed word or "unknown". */
export function parseGrantResult(v: unknown, tabId: string): GrantResult | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (o.tabId !== tabId || typeof o.ok !== 'boolean') return null
  if (o.ok) return { ok: true, code: null }
  if (o.code === undefined || o.code === null) return { ok: false, code: null }
  return { ok: false, code: typeof o.code === 'string' && CODE_RE.test(o.code) ? o.code : 'unknown' }
}

export type GrantWaitOutcome = { kind: 'ok' } | { kind: 'failed'; code: string } | { kind: 'closed' }

interface ChannelLike {
  onmessage: ((e: { data: unknown }) => void) | null
  close(): void
}
export interface GrantWaitDeps {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (h: unknown) => void
  openChannel: (name: string) => ChannelLike | null
  /** subscribes to `storage` events of other tabs/windows; returns the unsubscribe */
  onStorage: (fn: (key: string, value: string | null) => void) => () => void
}

export const POLL_MS = 500
/** the window closes itself right after it posts, so a closed window with no answer yet gets this long for the message to arrive */
export const CLOSED_GRACE_MS = 2000
/** a window still open this long is showing a page the user must act on (the platform's consent page) */
export const SLOW_MS = 8000
export const DEADLINE_MS = 5 * 60_000
/** a stored answer older than this is a leftover of an earlier attempt */
const STORED_MAX_AGE_MS = 120_000

export const browserWaitDeps = (): GrantWaitDeps => ({
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  openChannel: (name) => {
    try {
      return typeof BroadcastChannel === 'undefined' ? null : (new BroadcastChannel(name) as unknown as ChannelLike)
    } catch {
      return null
    }
  },
  onStorage: (fn) => {
    const h = (e: StorageEvent) => fn(e.key ?? '', e.newValue)
    window.addEventListener('storage', h)
    return () => window.removeEventListener('storage', h)
  },
})

/**
 * Waits for this tab's answer. Resolves once, then releases every listener and timer:
 *   ok / failed(code)  the window answered;
 *   closed             the window was closed with no answer (after a short grace), the deadline passed, or cancel() was called.
 * `win` is the window open() returned (its `.closed` is polled); null when there is none.
 */
export function awaitGrantResult(tabId: string, win: { closed: boolean } | null, deps: GrantWaitDeps, opts: { onSlow?: () => void } = {}) {
  let done = false
  let resolve!: (o: GrantWaitOutcome) => void
  const promise = new Promise<GrantWaitOutcome>((r) => (resolve = r))
  const timers = new Set<unknown>()
  const later = (fn: () => void, ms: number) => {
    const h = deps.setTimer(() => {
      timers.delete(h)
      fn()
    }, ms)
    timers.add(h)
    return h
  }
  const channel = deps.openChannel(GRANT_CHANNEL)
  let unsub: (() => void) | null = null
  const finish = (o: GrantWaitOutcome) => {
    if (done) return
    done = true
    for (const h of timers) deps.clearTimer(h)
    timers.clear()
    if (channel) {
      channel.onmessage = null
      channel.close()
    }
    unsub?.()
    resolve(o)
  }
  const accept = (r: GrantResult | null) => {
    if (r) finish(r.ok ? { kind: 'ok' } : { kind: 'failed', code: r.code ?? 'unknown' })
  }
  if (channel) channel.onmessage = (e) => accept(parseGrantResult(e.data, tabId))
  unsub = deps.onStorage((key, value) => {
    if (key !== GRANT_RESULT_KEY || !value) return
    try {
      const v = JSON.parse(value) as { at?: unknown }
      if (typeof v.at === 'number' && deps.now() - v.at > STORED_MAX_AGE_MS) return
      accept(parseGrantResult(v, tabId))
    } catch {
      /* not ours */
    }
  })

  let closedSeen = false
  const poll = () => {
    if (done || !win) return
    if (win.closed && !closedSeen) {
      closedSeen = true
      later(() => finish({ kind: 'closed' }), CLOSED_GRACE_MS)
      return
    }
    if (!closedSeen) later(poll, POLL_MS)
  }
  if (win) later(poll, POLL_MS)
  if (opts.onSlow) {
    const slow = opts.onSlow
    later(() => {
      if (!done && !closedSeen) slow()
    }, SLOW_MS)
  }
  later(() => finish({ kind: 'closed' }), DEADLINE_MS)
  return { promise, cancel: () => finish({ kind: 'closed' }) }
}

// ---- what cannot run with the app closed (design §15.19.1; the class comes from the server's shared/schedulesOffline.ts) ----------------------------------
/** The fixed set of tool kinds the copy knows; anything else is dropped, never shown. */
export const OFFLINE_GAP_TOOLS = ['genie_one', 'web_search', 'image_generation'] as const
export type OfflineGapTool = (typeof OFFLINE_GAP_TOOLS)[number]

/**
 * Reads `block.offline` ({ interactiveOnly: string[], genieSpaces?: boolean }): the tools the proposal's turn used that are `interactive_only` for a scheduled run, and whether
 * the Genie spaces stand in for Genie One. Lenient: a shape it does not know is "no gap" (the card then shows nothing, as before).
 */
export function offlineGaps(block: unknown): { tools: OfflineGapTool[]; genieSpaces: boolean } {
  const o = (block as { offline?: { interactiveOnly?: unknown; genieSpaces?: unknown } } | null | undefined)?.offline
  const list = Array.isArray(o?.interactiveOnly) ? o.interactiveOnly : []
  const tools = OFFLINE_GAP_TOOLS.filter((t) => list.includes(t))
  return { tools, genieSpaces: o?.genieSpaces === true }
}
