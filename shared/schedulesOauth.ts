// Offline-grant scopes (design §15.4, sched-g). CONSTANTS ONLY: T1/T2 add their types next to these, the deploy scripts
// (scripts/schedules-oauth.sh / .ps1) carry a literal copy that shared/schedulesOauth.test.ts keeps equal to this file.
//
// Checked by T0 (assumptions isolated here, never inlined elsewhere):
//  - the exact strings of the integration's scope vocabulary (here: the same ones as the bundle's `user_api_scopes`);
//  - `iam.current-user:read` is implicit in every app token (it is not listed in databricks.yml);
//  - the integration token policy in scripts/schedules-oauth.* (access 60 min, refresh 30 d sliding, single-use rotation, 365 d absolute).

/** `openid email offline_access`: identity and the refresh token. */
export const BASE_SCOPES: readonly string[] = Object.freeze(['openid', 'email', 'offline_access'])

/** Exactly what a scheduled turn needs (§15.4): serving, SQL, Genie, Vector Search, MCP via the AI Gateway, who-am-I. */
export const OFFLINE_SCOPES: readonly string[] = Object.freeze([
  'serving.serving-endpoints',
  'sql',
  'dashboards.genie',
  'genie',
  'vectorsearch.vector-search-endpoints',
  'vectorsearch.vector-search-indexes',
  'ai-gateway',
  'iam.current-user:read',
])

/** Anything that writes executable content or reaches beyond a chat turn: refused at the callback and by lint. A scope is forbidden when it equals one of these or is below it (`jobs.jobs`). */
export const FORBIDDEN_SCOPES: readonly string[] = Object.freeze(['all-apis', 'jobs', 'workspace', 'sandbox', 'apps', 'clusters', 'pipelines', 'files', 'postgres'])

export function isForbiddenScope(scope: string): boolean {
  return FORBIDDEN_SCOPES.some((f) => scope === f || scope.startsWith(`${f}.`) || scope.startsWith(`${f}:`))
}
