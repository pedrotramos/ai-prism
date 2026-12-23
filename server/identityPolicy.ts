// S-01 (D19 = B): which requests fail closed with 503 identity_unverified while the identity binding (enforce mode)
// could not verify the token. One place, so the rule is the same in auth(), in the pre-routing preflight guard and
// in requireAdmin, and so a test can check it against the route table.
//
//   - every method other than GET, HEAD or OPTIONS (a mutation);
//   - every admin route, whatever its method (HEAD and OPTIONS included): the paths below;
//   - a few GETs that change state or complete an authorization (OAuth start/callback), ruled as writes.
//
// Everything else (a plain read, the SSE attach, keepalive, export status) keeps allow-and-warn.
// The admin paths are matched by path, not by "does the route use requireAdmin", because an implicit OPTIONS
// answer and a feature gate placed before requireAdmin never reach that middleware.
// server/identityBinding.adminCoverage.test.ts checks this list against every requireAdmin route of the route table.

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Paths whose every method is an admin capability (the routes behind requireAdmin that are not a mutation by method alone). */
const ADMIN_PATHS: RegExp[] = [
  /^\/api\/admins?(\/|$)/, // /api/admin/*, /api/admins, /api/admins/candidates, /api/admins/:principal
  /^\/api\/costs(\/|$)/, // GET /api/costs, /api/costs/meta
  /^\/api\/deck-templates\/default$/, // PUT (admin default)
  /^\/api\/deck-templates\/[^/]+\/scope$/, // POST (global scope)
]

/** GETs that start or complete an authorization or change state: treated as writes while the identity is unverified. */
const STATEFUL_GET_PATHS: RegExp[] = [
  /^\/api\/a2a\/oauth\/[^/]+\/(start|callback)$/,
  /^\/api\/schedules\/grant\/(start|callback)$/,
]

/**
 * The request path normalized the way Express would still route it, so the registries below cannot be sidestepped:
 * query and fragment dropped, an absolute-form target reduced to its path, case folded (Express routing is case-insensitive),
 * duplicate and trailing slashes collapsed, and percent-encoded characters decoded EXCEPT an encoded slash or backslash
 * (`%2F` stays inside its segment, as a route parameter would see it). Over-matching only refuses more, never less.
 */
export function pathOf(url: unknown): string {
  let p = String(url ?? '').split('#')[0]!.split('?')[0]!
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
  p = p.replace(/%([0-9a-f]{2})/gi, (m, h: string) => {
    const c = String.fromCharCode(parseInt(h, 16))
    return c === '/' || c === '\\' || c === '%' ? m : c
  })
  p = p.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  return p || '/'
}

function isReadMethod(method: unknown): boolean {
  return READ_METHODS.has(String(method || 'GET').toUpperCase())
}

export function isAdminPath(url: unknown): boolean {
  const p = pathOf(url)
  return ADMIN_PATHS.some((re) => re.test(p))
}

/** True when this request must fail closed (503 identity_unverified) while the identity is unverified. */
export function failsClosedWhileUnverified(method: unknown, url: unknown): boolean {
  if (!isReadMethod(method)) return true
  const p = pathOf(url)
  if (isAdminPath(p)) return true
  return String(method || 'GET').toUpperCase() === 'GET' ? STATEFUL_GET_PATHS.some((re) => re.test(p)) : false
}
