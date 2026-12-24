// Characterization test of the HTTP surface: the full route table (method,
// path and the middleware chain of each route) and the order of the app-level
// middleware. Splitting server/index.js into modules must not add, drop or
// re-guard a single route, so any change here has to be deliberate.
//
// Imports the app without listening (buildApp()) and without a database:
// registering routes touches no Postgres or workspace.
//
//   node --test server/routes/routeTable.test.ts
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
process.env.LOCAL_DEV_MODE = '1'

const app = (await import('../app.ts')).buildApp()
const { JSON_ROUTE_LIMITS } = await import('../middleware/security.ts')

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'dist')

// the slice of an Express router layer this test reads (app comes from untyped server/index.js)
type Layer = { route?: { path?: string }; handle: { name?: string }; regexp: RegExp }

const name = (fn: { name?: string }) => fn.name || '<anonymous>'

function routeLines() {
  const out: string[] = []
  for (const layer of app._router.stack) {
    if (!layer.route) continue
    const chain = layer.route.stack.map(name).join(',')
    for (const m of Object.keys(layer.route.methods)) out.push(`${m.toUpperCase()} ${layer.route.path} [${chain}]`)
  }
  return out
}

// every route, sorted; the chain shows auth/requireAdmin/upload guards per route
const EXPECTED_ROUTES = [
  'DELETE /api/a2a/oauth/:provider [auth,<anonymous>]',
  'DELETE /api/admin/a2a-oauth-providers/:id [auth,requireAdmin,<anonymous>]',
  'DELETE /api/admin/agent-catalog/:id [auth,requireAdmin,<anonymous>]',
  'DELETE /api/admin/branding [auth,requireAdmin,<anonymous>]',
  'DELETE /api/admin/mcp-catalog/:name [auth,requireAdmin,<anonymous>]',
  'DELETE /api/admin/model-endpoints/:endpointId [auth,requireAdmin,<anonymous>]',
  'DELETE /api/admin/uc-skills/:id [auth,requireAdmin,<anonymous>]',
  'DELETE /api/admins/:principal [auth,requireAdmin,<anonymous>]',
  'DELETE /api/agents/:id [auth,<anonymous>]',
  'DELETE /api/artifacts/:kind/:id [auth,<anonymous>]',
  'DELETE /api/deck-templates/:id [auth,<anonymous>]',
  'DELETE /api/full-exports/:exportId [auth,<anonymous>]',
  'DELETE /api/mcp/connections/:name [validConnectionName,auth,<anonymous>]',
  'DELETE /api/memory [auth,<anonymous>]',
  'DELETE /api/memory/:id [auth,<anonymous>]',
  'DELETE /api/pins/:kind/:ref [auth,<anonymous>]',
  'DELETE /api/projects/:id [auth,<anonymous>]',
  'DELETE /api/projects/:id/files/:fileId [auth,<anonymous>]',
  'DELETE /api/projects/:id/members/:kind/:principal [auth,<anonymous>]',
  'DELETE /api/projects/:id/sessions/:sessionId [auth,<anonymous>]',
  'DELETE /api/schedules/:id [auth,guard,<anonymous>]',
  'DELETE /api/schedules/grant [auth,<anonymous>]',
  'DELETE /api/sessions/:id [auth,<anonymous>]',
  'DELETE /api/shares/:token [auth,<anonymous>]',
  'DELETE /api/shares/:token/recipients/:kind/:principal [auth,<anonymous>]',
  'DELETE /api/skills/:id [auth,<anonymous>]',
  'DELETE /api/studio-agents/:id [auth,<anonymous>]',
  'DELETE /api/studio-agents/:id/broad-share-requests/:rid [auth,<anonymous>]',
  'GET * [<anonymous>]',
  'GET /api/a2a/oauth [auth,<anonymous>]',
  'GET /api/a2a/oauth/:provider/callback [auth,<anonymous>]',
  'GET /api/a2a/oauth/:provider/start [auth,<anonymous>]',
  'GET /api/admin/a2a-oauth-providers [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/agent-catalog [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/agent-share-requests [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/agent-share-requests/:id [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/agents [auth,agentsEnvGate,requireAdmin,<anonymous>]',
  'GET /api/admin/agents/settings [auth,agentsEnvGate,requireAdmin,<anonymous>]',
  'GET /api/admin/audit [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/egress/settings [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/ephemeral-chats [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/mcp-apps/settings [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/mcp-catalog [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/model-endpoints [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/model-routing [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/models/list-rates [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/oauth-connection [auth,requireAdmin,oauthConnectionAdminGet]',
  'GET /api/admin/observability/activity [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/observability/meta [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/schedules [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/schedules/settings [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/settings [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/shares [noStore,auth,requireAdmin,<anonymous>]',
  'GET /api/admin/uc-skills [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/uc-skills/:id/diff [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/uc-skills/discover [auth,requireAdmin,<anonymous>]',
  'GET /api/admin/usage/tools [auth,requireAdmin,adminToolUsageHandler]',
  'GET /api/admin/web-search/engine [auth,requireAdmin,webSearchEngineGet]',
  'GET /api/admin/web-search/status [auth,requireAdmin,webSearchStatusHandler]',
  'GET /api/admins [auth,requireAdmin,<anonymous>]',
  'GET /api/admins/candidates [auth,requireAdmin,<anonymous>]',
  'GET /api/agent-catalog [auth,<anonymous>]',
  'GET /api/agents [auth,<anonymous>]',
  'GET /api/agents/:id [auth,<anonymous>]',
  'GET /api/agents/:id/runs [auth,<anonymous>]',
  'GET /api/agents/status [auth,<anonymous>]',
  'GET /api/agents/tool-options [auth,<anonymous>]',
  'GET /api/artifacts [auth,<anonymous>]',
  'GET /api/artifacts/:kind/:id/chat-snapshots [auth,<anonymous>]',
  'GET /api/artifacts/:kind/:id/state [auth,<anonymous>]',
  'GET /api/artifacts/:kind/:id/thumbnail [auth,<anonymous>]',
  'GET /api/artifacts/:kind/:id/versions [auth,<anonymous>]',
  'GET /api/artifacts/:kind/:id/versions/:n [auth,<anonymous>]',
  'GET /api/artifacts/:kind/:id/versions/:n/export [auth,<anonymous>]',
  'GET /api/branding [auth,<anonymous>]',
  'GET /api/branding/fonts.css [auth,<anonymous>]',
  'GET /api/branding/fonts/s/:family/:version/:file [auth,<anonymous>]',
  'GET /api/costs [auth,requireAdmin,costsHandler]',
  'GET /api/costs/meta [auth,requireAdmin,costsMetaHandler]',
  'GET /api/deck-templates [auth,<anonymous>]',
  'GET /api/deck-templates/:id [auth,<anonymous>]',
  'GET /api/deck-templates/selected [auth,<anonymous>]',
  'GET /api/decks/:id [auth,<anonymous>]',
  'GET /api/documents/:id [auth,<anonymous>]',
  'GET /api/documents/:id/export [auth,<anonymous>]',
  'GET /api/events [auth,<anonymous>]',
  'GET /api/full-exports/:exportId [auth,<anonymous>]',
  'GET /api/full-exports/:exportId/file [auth,<anonymous>]',
  'GET /api/geo/:file [handler]',
  'GET /api/health [auth,healthHandler]',
  'GET /api/image-models [auth,<anonymous>]',
  'GET /api/images/:id [auth,<anonymous>]',
  'GET /api/keepalive [auth,<anonymous>]',
  'GET /api/mcp-apps/:toolCallId/context [auth,<anonymous>]',
  'GET /api/mcp-apps/status [auth,<anonymous>]',
  'GET /api/mcp-apps/view/:toolCallId [auth,<anonymous>]',
  'GET /api/mcp/connections [auth,<anonymous>]',
  'GET /api/me [auth,<anonymous>]',
  'GET /api/memory [auth,<anonymous>]',
  'GET /api/models [auth,<anonymous>]',
  'GET /api/notifications [auth,<anonymous>]',
  'GET /api/oauth-connection [auth,oauthConnectionStatus]',
  'GET /api/pins [auth,<anonymous>]',
  'GET /api/preferences [auth,<anonymous>]',
  'GET /api/projects [auth,<anonymous>]',
  'GET /api/projects/:id [auth,<anonymous>]',
  'GET /api/projects/:id/files [auth,<anonymous>]',
  'GET /api/projects/:id/files/:fileId [auth,<anonymous>]',
  'GET /api/projects/:id/members [auth,<anonymous>]',
  'GET /api/projects/:id/sessions [auth,<anonymous>]',
  'GET /api/schedules [auth,guard,<anonymous>]',
  'GET /api/schedules/:id/runs [auth,guard,<anonymous>]',
  'GET /api/schedules/grant [auth,<anonymous>]',
  'GET /api/schedules/grant/callback [auth,guard,<anonymous>]',
  'GET /api/schedules/grant/start [auth,guard,<anonymous>]',
  'GET /api/schedules/unread [auth,<anonymous>]',
  'GET /api/search [auth,<anonymous>]',
  'GET /api/sessions [auth,<anonymous>]',
  'GET /api/sessions/:id [auth,<anonymous>]',
  'GET /api/sessions/:id/messages [auth,<anonymous>]',
  'GET /api/sessions/:id/turn [auth,<anonymous>]',
  'GET /api/shares [auth,<anonymous>]',
  'GET /api/shares/:token [auth,<anonymous>]',
  'GET /api/shares/:token/images/:imageId [auth,<anonymous>]',
  'GET /api/shares/:token/recipients [auth,<anonymous>]',
  'GET /api/shares/:token/thumbnail [auth,<anonymous>]',
  'GET /api/shares/:token/versions [auth,<anonymous>]',
  'GET /api/shares/:token/versions/:n [auth,<anonymous>]',
  'GET /api/shares/:token/versions/:n/export [auth,<anonymous>]',
  'GET /api/shares/preview [auth,<anonymous>]',
  'GET /api/skills [auth,<anonymous>]',
  'GET /api/skills/:id [auth,<anonymous>]',
  'GET /api/spreadsheets/:id [auth,<anonymous>]',
  'GET /api/spreadsheets/:id/export [auth,<anonymous>]',
  'GET /api/studio-agent-runs/:runId [auth,<anonymous>]',
  'GET /api/studio-agents [auth,<anonymous>]',
  'GET /api/studio-agents/:id [auth,<anonymous>]',
  'GET /api/studio-agents/:id/broad-share-requests [auth,<anonymous>]',
  'GET /api/studio-agents/:id/runs [auth,<anonymous>]',
  'GET /api/studio-agents/:id/versions [auth,<anonymous>]',
  'GET /api/studio-agents/:id/versions/:v [auth,<anonymous>]',
  'GET /api/studio-agents/node-catalog [auth,<anonymous>]',
  'GET /api/tool-policy [auth,<anonymous>]',
  'GET /api/tools/genie/search [auth,<anonymous>]',
  'GET /api/tools/mcp/external/search [auth,<anonymous>]',
  'GET /api/tools/search [auth,<anonymous>]',
  'GET /api/tools/vector-search/search [auth,<anonymous>]',
  'GET /api/tour [auth,<anonymous>]',
  'GET /api/turns/:runId/events [auth,<anonymous>]',
  'GET /api/turns/unread [auth,<anonymous>]',
  'GET /api/usage/summary [auth,<anonymous>]',
  'PATCH /api/agents/:id [auth,<anonymous>]',
  'PATCH /api/deck-templates/:id [auth,<anonymous>]',
  'PATCH /api/deck-templates/:id/logos [auth,<anonymous>]',
  'PATCH /api/decks/:id [auth,<anonymous>]',
  'PATCH /api/documents/:id [auth,<anonymous>]',
  'PATCH /api/memory/:id [auth,<anonymous>]',
  'PATCH /api/messages/:id/activate [auth,<anonymous>]',
  'PATCH /api/projects/:id [auth,<anonymous>]',
  'PATCH /api/projects/:id/members/:kind/:principal [auth,<anonymous>]',
  'PATCH /api/schedules/:id [auth,guard,<anonymous>]',
  'PATCH /api/sessions/:id [auth,<anonymous>]',
  'PATCH /api/shares/:token [auth,<anonymous>]',
  'PATCH /api/shares/:token/recipients/:kind/:principal [auth,<anonymous>]',
  'PATCH /api/spreadsheets/:id [auth,<anonymous>]',
  'PATCH /api/studio-agents/:id [auth,<anonymous>]',
  'POST /api/admin/agent-catalog [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/agent-catalog/:id/verify [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/agent-share-requests/:id/approve [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/agent-share-requests/:id/reject [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/agent-share-requests/:id/revoke [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/agents/:id/approve [auth,agentsEnvGate,requireAdmin,<anonymous>]',
  'POST /api/admin/agents/:id/reject [auth,agentsEnvGate,requireAdmin,<anonymous>]',
  'POST /api/admin/agents/:id/revoke [auth,agentsEnvGate,requireAdmin,<anonymous>]',
  'POST /api/admin/branding/extract-folder [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/branding/extract-url [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/mcp-catalog/inspect [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/model-endpoints/:endpointId/restore [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/oauth-connection/verify [auth,requireAdmin,oauthConnectionVerify]',
  'POST /api/admin/schedule-owners/pause [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/schedule-owners/resume [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/schedules/:id/pause [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/schedules/:id/resume [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/schedules/rotate-key [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/shares/:id/revoke [noStore,auth,requireAdmin,<anonymous>]',
  'POST /api/admin/uc-skills/release [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/uc-skills/resync [auth,requireAdmin,<anonymous>]',
  'POST /api/admin/web-search/verify [auth,requireAdmin,webSearchVerifyHandler]',
  'POST /api/admins [auth,requireAdmin,<anonymous>]',
  'POST /api/agents [auth,<anonymous>]',
  'POST /api/agents/:id/disable [auth,<anonymous>]',
  'POST /api/agents/:id/enable [auth,<anonymous>]',
  'POST /api/agents/:id/run [auth,<anonymous>]',
  'POST /api/agents/:id/submit [auth,<anonymous>]',
  'POST /api/agents/schedule-preview [auth,<anonymous>]',
  'POST /api/artifacts/:kind/:id/versions [auth,<anonymous>]',
  'POST /api/artifacts/:kind/:id/versions/:n/export [auth,<anonymous>]',
  'POST /api/artifacts/:kind/:id/versions/:n/restore [auth,<anonymous>]',
  'POST /api/chat [auth,uploadGuard,rebindUsageScope,<anonymous>]',
  'POST /api/deck-templates [auth,<anonymous>]',
  'POST /api/deck-templates/:id/scope [auth,requireAdmin,<anonymous>]',
  'POST /api/deck-templates/:id/select [auth,<anonymous>]',
  'POST /api/deck-templates/label-assets [auth,<anonymous>]',
  'POST /api/decks/:id/export-html [auth,<anonymous>]',
  'POST /api/decks/:id/tweak [auth,<anonymous>]',
  'POST /api/documents/:id/tweak [auth,<anonymous>]',
  'POST /api/mcp-apps/:toolCallId/tools/call [auth,<anonymous>]',
  'POST /api/mcp/connections/:name [validConnectionName,auth,<anonymous>]',
  'POST /api/mcp/connections/:name/probe [validConnectionName,auth,<anonymous>]',
  'POST /api/memory [auth,<anonymous>]',
  'POST /api/notifications/:id/read [auth,<anonymous>]',
  'POST /api/projects [auth,<anonymous>]',
  'POST /api/projects/:id/files [auth,<anonymous>]',
  'POST /api/projects/:id/members [auth,<anonymous>]',
  'POST /api/projects/:id/sessions [auth,<anonymous>]',
  'POST /api/schedules/:id/pause [auth,guard,<anonymous>]',
  'POST /api/schedules/:id/resume [auth,guard,<anonymous>]',
  'POST /api/schedules/:id/run [auth,guard,<anonymous>]',
  'POST /api/schedules/opened [auth,guard,<anonymous>]',
  'POST /api/schedules/proposals/accept [auth,<anonymous>]',
  'POST /api/sessions/:id/compact [auth,<anonymous>]',
  'POST /api/sessions/:id/continue [auth,<anonymous>]',
  'POST /api/sessions/:id/messages/:messageId/edit [auth,<anonymous>]',
  'POST /api/sessions/:id/messages/:messageId/question-answers [auth,<anonymous>]',
  'POST /api/sessions/:id/messages/:messageId/regenerate [auth,<anonymous>]',
  'POST /api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export [auth,jsonParser,<anonymous>]',
  'POST /api/sessions/:id/turn/opened [auth,<anonymous>]',
  'POST /api/shares [auth,<anonymous>]',
  'POST /api/shares/:token/fork [auth,<anonymous>]',
  'POST /api/shares/:token/recipients [auth,<anonymous>]',
  'POST /api/shares/:token/versions/:n/export [auth,<anonymous>]',
  'POST /api/skills [auth,writeSkillHandler]',
  'POST /api/skills/upload [auth,multerMiddleware,rebindUsageScope,<anonymous>]',
  'POST /api/spreadsheets/:id/tweak [auth,<anonymous>]',
  'POST /api/studio-agent-runs/:runId/approval [auth,<anonymous>]',
  'POST /api/studio-agent-runs/:runId/cancel [auth,<anonymous>]',
  'POST /api/studio-agents [auth,<anonymous>]',
  'POST /api/studio-agents/:id/broad-share-requests [auth,<anonymous>]',
  'POST /api/studio-agents/:id/duplicate [auth,<anonymous>]',
  'POST /api/studio-agents/:id/publish [auth,<anonymous>]',
  'POST /api/studio-agents/:id/run [auth,<anonymous>]',
  'POST /api/studio-agents/validate [auth,<anonymous>]',
  'POST /api/tool-approvals/:id/decision [auth,<anonymous>]',
  'POST /api/turns/:runId/background [auth,<anonymous>]',
  'POST /api/turns/:runId/cancel [auth,<anonymous>]',
  'PUT /api/admin/a2a-oauth-providers/:id [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/agent-catalog/:id/enabled [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/agents/settings [auth,agentsEnvGate,requireAdmin,<anonymous>]',
  'PUT /api/admin/branding [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/egress/settings [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/mcp-apps/settings [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/mcp-catalog/:name [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/mcp-catalog/:name/tool-classes/:tool [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/model-endpoints-order [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/model-endpoints/:endpointId [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/model-routing [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/oauth-connection [auth,requireAdmin,oauthConnectionAdminPut]',
  'PUT /api/admin/schedules/settings [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/settings [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/tool-policy/:key [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/tool-prices/:key [auth,requireAdmin,adminToolPriceHandler]',
  'PUT /api/admin/uc-skills/sources [auth,requireAdmin,<anonymous>]',
  'PUT /api/admin/web-search/engine [auth,requireAdmin,webSearchEnginePut]',
  'PUT /api/deck-templates/default [auth,requireAdmin,<anonymous>]',
  'PUT /api/image-models/selected [auth,<anonymous>]',
  'PUT /api/pins/:kind/:ref [auth,<anonymous>]',
  'PUT /api/preferences [auth,<anonymous>]',
  'PUT /api/skills/:id [auth,<anonymous>]',
  'PUT /api/skills/uc/:id/mode [auth,<anonymous>]',
  'PUT /api/studio-agents/:id/graph [auth,<anonymous>]',
  'PUT /api/studio-agents/:id/members [auth,<anonymous>]',
  'PUT /api/tour [auth,<anonymous>]',
]

test('route table: same routes with the same middleware chain', () => {
  assert.deepEqual([...routeLines()].sort(), EXPECTED_ROUTES)
})

test('route table: no duplicate method+path', () => {
  const keys = routeLines().map((l) => l.replace(/ \[.*$/, ''))
  assert.equal(new Set(keys).size, keys.length)
})

test('app middleware: installed in order (CSRF guard before rate limit and body parsing)', () => {
  const layers = app._router.stack.filter((l: Layer) => !l.route).map((l: Layer) => name(l.handle))
  // requestId (first: every response carries x-request-id); security answers
  // /api/csp-report before CSRF
  const expected = [
    'query',
    'expressInit',
    'requestIdMiddleware',
    'securityHeadersMiddleware',
    'securityMiddleware',
    'csrfGuardMiddleware',
    'rateLimitMiddleware',
    // S-01: an implicit OPTIONS on an admin path is identity-checked before routing
    'unverifiedAdminPreflight',
    'jsonBodyParserMiddleware',
    // fb-sidebar: a response hook on the pin / chat / project mutation routes that publishes the sidebar_changed event
    'sidebarEventsMiddleware',
    // the two admin families that are never cached (adminShares, adminObservability): mounted before auth and requireAdmin
    'noStore',
    'noStore',
  ]
  if (fs.existsSync(DIST)) expected.push('serveStatic')
  expected.push('finalErrorHandlerMiddleware')
  assert.deepEqual(layers, expected)
  const csrf = app._router.stack.find((l: Layer) => name(l.handle) === 'csrfGuardMiddleware')
  assert.ok(csrf.regexp.test('/api/chat'), 'CSRF guard is mounted on /api')
  assert.ok(!csrf.regexp.test('/index.html'), 'CSRF guard is not mounted on the static frontend')
})

// Every route that can carry a request body has to pick its JSON body-limit
// class in server/middleware/security.ts (JSON_ROUTE_LIMITS): a new write route
// fails here instead of inheriting the 1 MB default without anyone deciding it.
test('body limits: every state-changing route has an explicit class, and no entry is stale', () => {
  const routes = new Set<string>()
  for (const layer of app._router.stack) {
    if (!layer.route) continue
    for (const m of Object.keys(layer.route.methods)) if (m !== 'get') routes.add(`${m.toUpperCase()} ${layer.route.path}`)
  }
  const listed = new Set(JSON_ROUTE_LIMITS.map((r: { method: string; path: string }) => `${r.method} ${r.path}`))
  assert.deepEqual([...routes].filter((r) => !listed.has(r)).sort(), [], 'routes without a body-limit class')
  assert.deepEqual([...listed].filter((r) => !routes.has(r)).sort(), [], 'body-limit entries for routes that do not exist')
})

test('app middleware: numeric :id / :messageId params are validated app-wide', () => {
  assert.deepEqual(Object.keys(app._router.params).sort(), ['id', 'messageId'])
})

test('static catch-all comes after every API route; the error handler is last', { skip: !fs.existsSync(DIST) && 'client/dist not built' }, () => {
  const stack = app._router.stack
  const catchAll = stack.findIndex((l: Layer) => l.route?.path === '*')
  const lastApi = stack.findLastIndex((l: Layer) => l.route?.path?.startsWith('/api/'))
  assert.ok(catchAll > lastApi, 'GET * is registered after the last /api route')
  assert.equal(name(stack[catchAll - 1].handle), 'serveStatic')
  assert.equal(name(stack[stack.length - 1].handle), 'finalErrorHandlerMiddleware')
})
