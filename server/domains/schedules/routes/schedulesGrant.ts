// The offline grant's routes (sched-g-t3, design-schedules-jobs.md §15.4, §15.5, §15.8): how a user lets AI Prism run her schedules while she is offline.
//
//   GET    /api/schedules/grant            her GrantView (state, code, capability). Nothing else: no token, no scope list, no other user's row
//   GET    /api/schedules/grant/start      ?mode=popup|redirect&return=<#/route>&tab=<id>   302 to the platform's authorize URL + a __Host- nonce cookie
//   GET    /api/schedules/grant/callback   ?code&state   the platform's return, behind the Apps proxy. popup: a CSP-nonced page that tells the opener
//                                          (BroadcastChannel, localStorage fallback) and closes itself; redirect: a 302 back to the chat route
//   DELETE /api/schedules/grant            "Desativar": the grant row is deleted, her active schedules pause as paused_system / not_authorized
//
// The user is always the one the proxy names (`authed(req).email`): no route takes an owner, an e-mail or an id, so another user's grant cannot even be addressed.
// The state, the PKCE verifier and the browser binding live in server/domains/schedules/offlineGrant.ts; this file only moves them between HTTP and that module:
//   - the nonce cookie is HttpOnly, Secure, SameSite=Lax (the platform's return is a top-level GET), `__Host-` prefixed (Path=/, no Domain) and REQUIRED on the return;
//   - `return` is a hash route (`#/schedules`, `#/chat/<id>`), checked here and again where the state is opened: never a URL, never a path;
//   - the page and the redirect carry only a fixed code from a fixed set. The authorization code, the state, the nonce and every token stay out of every body,
//     header, redirect target and log line (the only log lines are fixed words and a fixed code).
// D61: this feature never touches the app service principal. A route here never reads the caller's own access token either: the grant mints its own.
import { randomBytes } from 'node:crypto'
import type { Express, Request, RequestHandler, Response } from 'express'

import { authed } from '../../../routes/authed.ts'
import { auth as defaultAuth } from '../../../middleware/auth.ts'
import { schedulesEnvelopeEnabled } from '../envelope.ts'
import { OfflineGrantError, sharedOfflineGrant } from '../offlineGrant.ts'
import type { BeginMode, OfflineGrant } from '../offlineGrant.ts'
import { readEnvelopePersisted } from '../../../db/agentScheduler.ts'
import { pauseSchedulesNotAuthorized, resumeSchedulesAfterGrant } from '../../../db/schedules.ts'
import { logger } from '../../../log.ts'
import type { GrantView } from '../../../../shared/schedulesOauth.ts'

/** What a grant does to the owner's schedules: injected by tests, the SQL of server/db/schedules.ts in production. */
export interface GrantSchedules {
  /** a grant was stored: resumes what the lack of one paused, from now. Returns how many */
  resumeAfterGrant(owner: string): Promise<number>
  /** the grant was deleted: pauses the active ones as `not_authorized`. Returns how many */
  pauseAfterRevoke(owner: string): Promise<number>
}

type Env = Record<string, string | undefined>
export interface ScheduleGrantRouteDeps {
  auth?: RequestHandler
  grant?: OfflineGrant
  schedules?: GrantSchedules
  env?: Env
  /** the admin's envelope switch as the engine cache holds it, with no database read (tests); production: schedulesEnvelopeEnabled */
  envelopeEnabled?: () => boolean
  /** the admin's switch as the database holds it, read at the moment an authorization starts (another replica's OFF is not in this process's cache); a failed read is OFF. Production: readEnvelopePersisted */
  envelopeGate?: () => Promise<boolean>
}

const NONCE_COOKIE = '__Host-aip_schedules_grant'
const TAB_COOKIE = '__Host-aip_schedules_grant_tab'
const COOKIE_MAX_AGE_S = 600
const RETURN_RE = /^#\/[a-z0-9/_-]{0,64}$/
const TAB_RE = /^[A-Za-z0-9_-]{6,40}$/
const CHANNEL = 'aiprism-grant'
const RESULT_KEY = 'aiprism-grant-result'
/** the refusals that prove nothing about this browser or this user: they never end a flow she may have under way */
const UNBOUND: ReadonlySet<string> = new Set(['invalid_state', 'state_expired', 'grant_identity_mismatch', 'denied', 'key_unavailable'])
/** the refusals that are nobody's fault: the page says "try again" (key_unavailable leaves the state unspent, so the same return works; after a token-endpoint failure she starts again) */
const RETRYABLE: ReadonlySet<string> = new Set(['key_unavailable', 'token_endpoint_unavailable'])
const RETRY_AFTER_S = '30'

/** every code a return can carry, with the HTTP status of the page that carries it */
const STATUS: Readonly<Record<string, number>> = {
  invalid_request: 400,
  invalid_return: 400,
  invalid_state: 400,
  state_expired: 400,
  state_used: 400,
  denied: 400,
  grant_scope_invalid: 400,
  grant_expired: 400,
  grant_revoked: 400,
  grant_undecryptable: 400,
  not_authorized: 400,
  app_access_revoked: 403,
  owner_inactive: 403,
  grant_identity_mismatch: 403,
  oauth_not_configured: 503,
  admin_off: 403,
  token_endpoint_unavailable: 503,
  key_unavailable: 503,
  internal_error: 500
}
const codeOf = (c: unknown): string => (typeof c === 'string' && Object.hasOwn(STATUS, c) ? c : 'internal_error')

type Lang = 'pt' | 'en' | 'es'
/** the words of the page the window shows for a moment (the client's catalogs are not loaded here). Never "token", "OAuth", "job" or "workspace". */
const WORDS: Readonly<Record<Lang, { title: string; connecting: string; done: string; failed: string; retry: string; back: string }>> = {
  pt: { title: 'AI Prism', connecting: 'Conectando com a sua conta…', done: 'Pronto. Você já pode fechar esta janela.', failed: 'Não foi possível concluir a autorização.', retry: 'Serviço indisponível no momento. Tente novamente em instantes.', back: 'Voltar ao AI Prism' },
  en: { title: 'AI Prism', connecting: 'Connecting to your account…', done: 'Done. You can close this window.', failed: 'We could not complete the authorization.', retry: 'The service is unavailable right now. Please try again in a moment.', back: 'Back to AI Prism' },
  es: { title: 'AI Prism', connecting: 'Conectando con tu cuenta…', done: 'Listo. Ya puedes cerrar esta ventana.', failed: 'No pudimos completar la autorización.', retry: 'El servicio no está disponible por ahora. Inténtalo de nuevo en unos instantes.', back: 'Volver a AI Prism' }
}
function langOf(req: Request): Lang {
  for (const part of String(req.headers['accept-language'] ?? '').split(',').slice(0, 6)) {
    const tag = part.trim().slice(0, 2).toLowerCase()
    if (tag === 'pt' || tag === 'en' || tag === 'es') return tag
  }
  return 'en'
}

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
/** JSON that is safe inside an inline <script>: the characters that can end it or break a JS string are escaped */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

/** A query value that is present exactly once: the string, undefined when absent, null when it is repeated or not a string. */
function one(v: unknown): string | undefined | null {
  if (v === undefined) return undefined
  return typeof v === 'string' ? v : null
}
function cookieOf(req: Request, name: string): string {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim().slice(0, 256)
  }
  return ''
}
const setCookie = (res: Response, name: string, value: string) => res.append('Set-Cookie', `${name}=${value}; Max-Age=${COOKIE_MAX_AGE_S}; Path=/; HttpOnly; Secure; SameSite=Lax`)
const clearCookie = (res: Response, name: string) => res.append('Set-Cookie', `${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`)

/** The self-closing page. `nonce` is fresh per response; the inline script is the only script and the CSP names exactly it. */
function pageHtml(lang: Lang, msg: { tabId: string; ok: boolean; code: string | null; retry: boolean }, nonce: string): string {
  const w = WORDS[lang]
  const bad = msg.retry ? w.retry : w.failed
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escHtml(w.title)}</title>
<style nonce="${nonce}">:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;display:grid;place-items:center;align-content:center;gap:.75rem;min-height:100vh;margin:0;text-align:center;padding:1rem}a{color:inherit}</style></head>
<body><p id="m">${escHtml(msg.ok ? w.connecting : bad)}</p><p id="b" hidden><a href="/">${escHtml(w.back)}</a></p>
<script nonce="${nonce}">
(function () {
  var msg = ${scriptJson({ type: CHANNEL, ...msg })};
  try { var ch = new BroadcastChannel('${CHANNEL}'); ch.postMessage(msg); ch.close(); } catch (e) {}
  try { localStorage.setItem('${RESULT_KEY}', JSON.stringify({ tabId: msg.tabId, ok: msg.ok, code: msg.code, retry: msg.retry, at: Date.now() })); } catch (e) {}
  var words = ${scriptJson({ done: w.done, failed: bad })};
  setTimeout(function () {
    document.getElementById('m').textContent = msg.ok ? words.done : words.failed;
    document.getElementById('b').hidden = false;
  }, 1200);
  window.close();
})();
</script></body></html>`
}

/** A top-level navigation (the popup, or the same-tab redirect) asks for a page; fetch/XHR callers ask for JSON (or anything). */
const wantsPage = (req: Request): boolean => req.accepts(['json', 'html']) === 'html' && /text\/html/i.test(String(req.headers.accept ?? ''))

/** The page a popup shows (and closes): fixed words in the user's language and a fixed code; never a cause, a host or a secret. */
function sendGrantPage(res: Response, lang: Lang, status: number, msg: { tabId: string; ok: boolean; code: string | null; retry: boolean }) {
  const nonce = randomBytes(18).toString('base64')
  res.setHeader('Cache-Control', 'private, no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  if (RETRYABLE.has(msg.code ?? '')) res.setHeader('Retry-After', RETRY_AFTER_S)
  res.setHeader('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`)
  res.status(status).type('html').send(pageHtml(lang, msg, nonce))
}

export default function registerScheduleGrantRoutes(app: Express, deps: ScheduleGrantRouteDeps = {}) {
  const auth = deps.auth ?? defaultAuth
  const env = deps.env ?? process.env
  const envelopeEnabled = deps.envelopeEnabled ?? schedulesEnvelopeEnabled
  const envelopeGate = deps.envelopeGate ?? readEnvelopePersisted
  const persistedOn = async (): Promise<boolean> => {
    try {
      return (await envelopeGate()) === true
    } catch {
      return false // an unreadable switch is OFF
    }
  }
  let grant = deps.grant
  const g = () => (grant ??= sharedOfflineGrant())
  const sched: GrantSchedules = deps.schedules ?? { resumeAfterGrant: resumeSchedulesAfterGrant, pauseAfterRevoke: pauseSchedulesNotAuthorized }
  const enabled = () => env.SCHEDULES_ENABLED === '1'

  const guard: RequestHandler = (_req, res, next) => {
    if (!enabled()) return void res.status(404).json({ error: 'schedules_disabled', code: 'schedules_disabled' })
    next()
  }
  const noStore = (res: Response) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
  }
  const failJson = (res: Response, what: string, status: number, code: string) => {
    logger.warn(`schedule grant: ${what} failed (code=${code})`) // a fixed word and a fixed code: the cause can carry a host, a path or a token
    if (!res.headersSent) res.status(status).json({ error: code, code })
  }
  const fail = failJson

  /** the view with the capability the deploy and the admin decide (the grant only knows whether the integration is configured) */
  const withCapability = (v: GrantView): GrantView => (!enabled() ? { ...v, capability: 'feature_off' } : v.capability === 'ok' && !envelopeEnabled() ? { ...v, capability: 'admin_off' } : v)

  app.get('/api/schedules/grant', auth, async (req, res) => {
    try {
      noStore(res)
      if (!enabled()) return void res.json({ state: 'none', capability: 'feature_off' } satisfies GrantView)
      res.json(withCapability(await g().state(authed(req).email)))
    } catch {
      fail(res, 'state', 500, 'internal_error')
    }
  })

  app.get('/api/schedules/grant/start', auth, guard, async (req, res) => {
    // a popup that cannot start gets a page (the opener is told by tab id and the window closes), never raw JSON; fetch/XHR callers keep the JSON
    const page = wantsPage(req)
    const tabParam = one(req.query.tab)
    const tabId = typeof tabParam === 'string' && TAB_RE.test(tabParam) ? tabParam : ''
    const fail = (r: Response, what: string, status: number, code: string) => {
      if (!page) return failJson(r, what, status, code)
      logger.warn(`schedule grant: ${what} failed (code=${code})`)
      const c = codeOf(code)
      if (!r.headersSent) sendGrantPage(r, langOf(req), STATUS[c] ?? status, { tabId, ok: false, code: c, retry: RETRYABLE.has(c) })
    }
    try {
      const mode = one(req.query.mode)
      const returnTo = one(req.query.return)
      const tab = one(req.query.tab)
      if (mode === null || (mode !== undefined && mode !== 'popup' && mode !== 'redirect')) return fail(res, 'start', 400, 'invalid_request')
      if (returnTo === null || (returnTo !== undefined && !RETURN_RE.test(returnTo))) return fail(res, 'start', 400, 'invalid_return')
      if (tab === null || (tab !== undefined && !TAB_RE.test(tab))) return fail(res, 'start', 400, 'invalid_request')
      // the admin's switch is off: no authorization starts (nothing is exchanged later either: the callback and `complete` refuse the same way)
      if (!envelopeEnabled() || !(await persistedOn())) return fail(res, 'start', 403, 'admin_off')
      const b = await g().begin(authed(req).email, (mode ?? 'popup') as BeginMode, returnTo)
      noStore(res)
      setCookie(res, NONCE_COOKIE, b.nonceCookie)
      if (tab) setCookie(res, TAB_COOKIE, tab)
      res.redirect(302, b.authorizeUrl)
    } catch (e) {
      if (e instanceof OfflineGrantError) {
        if (e.code === 'key_unavailable') {
          res.setHeader('Retry-After', RETRY_AFTER_S) // the key store is unreachable: not the user's fault, try again
          return fail(res, 'start', 503, 'key_unavailable')
        }
        return fail(res, 'start', e.code === 'oauth_not_configured' ? 503 : 400, e.code === 'invalid_return' || e.code === 'invalid_request' || e.code === 'oauth_not_configured' ? e.code : 'internal_error')
      }
      fail(res, 'start', 500, 'internal_error')
    }
  })

  app.get('/api/schedules/grant/callback', auth, guard, async (req, res) => {
    const lang = langOf(req)
    const tabCookie = cookieOf(req, TAB_COOKIE)
    const tabId = TAB_RE.test(tabCookie) ? tabCookie : ''
    /** the page a popup shows (and closes), or a refusal: always fixed words and a fixed code */
    const refuse = (code: string) => {
      const c = codeOf(code)
      if (!UNBOUND.has(c)) {
        clearCookie(res, NONCE_COOKIE)
        clearCookie(res, TAB_COOKIE)
      }
      sendPage(res, STATUS[c] ?? 500, { tabId, ok: false, code: c, retry: RETRYABLE.has(c) })
    }
    const sendPage = (r: Response, status: number, msg: { tabId: string; ok: boolean; code: string | null; retry: boolean }) => sendGrantPage(r, lang, status, msg)
    try {
      const email = authed(req).email
      const code = one(req.query.code)
      const state = one(req.query.state)
      const denied = one(req.query.error)
      // the platform turned the user down (or failed): its words are never read, shown or logged
      if (denied === null || (typeof denied === 'string' && denied !== '')) return refuse('denied')
      const nonce = cookieOf(req, NONCE_COOKIE)
      if (!nonce || !code || !state) return refuse('invalid_state')
      // the admin's switch is off: the authorization code is NOT exchanged and no user token is presented (the persisted fence inside `complete` checks again)
      if (!envelopeEnabled()) return refuse('admin_off')
      const r = await g().complete({ forwardedEmail: email, code, state, nonceCookie: nonce })
      if (!r.ok) {
        logger.warn(`schedule grant: callback refused (code=${codeOf(r.code)})`)
        return refuse(r.code)
      }
      clearCookie(res, NONCE_COOKIE)
      clearCookie(res, TAB_COOKIE)
      try {
        await sched.resumeAfterGrant(email)
      } catch {
        // the grant is stored: it is her consent and it is what the next slot needs. The paused schedules resume the next time she opens them
        logger.warn('schedule grant: resume after grant failed')
      }
      if (r.mode === 'redirect') {
        const back = r.returnTo && RETURN_RE.test(r.returnTo) ? r.returnTo : ''
        noStore(res)
        return void res.redirect(302, `/?schedules_grant=ok${back}`)
      }
      sendPage(res, 200, { tabId, ok: true, code: null, retry: false })
    } catch {
      logger.warn('schedule grant: callback failed (code=internal_error)')
      if (!res.headersSent) refuse('internal_error')
    }
  })

  app.delete('/api/schedules/grant', auth, async (req, res) => {
    try {
      const email = authed(req).email
      await g().revoke(email) // the credential first: if the pause below fails, a retry still ends in the same place
      await sched.pauseAfterRevoke(email)
      noStore(res)
      res.json(withCapability(await g().state(email)))
    } catch {
      fail(res, 'delete', 500, 'internal_error')
    }
  })
}
