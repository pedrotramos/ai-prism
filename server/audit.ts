// Admin audit trail (W2-5, migration 0007, threat model G8).
//
// Every admin mutation writes one admin_audit row INSIDE the transaction of the
// mutation (recordAdminAction(c, …) from the db function that changes the
// data), so a mutation can never commit without its row, nor a row without its
// mutation. A refused or no-op mutation (0 rows, RLS denial) writes nothing.
//
// The actor is stored as a hash, never as the e-mail. Since W2-17 (2026-11-19)
// the hash is KEYED: 'h2:' + the first 12 hex of HMAC-SHA256(APP_AUDIT_HASH_KEY,
// lowercased e-mail), so a dictionary of plausible e-mails cannot reverse it
// without the app secret. Without the key (local dev, tests, a deployment that
// did not wire the secret) the legacy scheme stays: the first 12 hex of the
// unsalted sha256 (userHash, the `user_hash` of the request logs), no prefix,
// and ONE warning is logged at boot. Rows written before W2-17 are legacy rows
// and keep their value (no re-keying); the prefix tells the schemes apart.
// Targets that are a user principal are hashed the same way; details are
// redacted (no e-mails, tokens or SQL) and capped. The sweep writes as
// SYSTEM_ACTOR, the deploy's first-admin seed as BOOTSTRAP_ADDED_BY.
//
// The table is append-only for the app role: no UPDATE/DELETE policy, and the
// grants revoke those privileges too. Only admins read it (GET /api/admin/audit), and only through the SECURITY DEFINER
// aip_admin_* functions of 0046: the admin flag alone reads no raw row.
import { createHmac } from 'node:crypto'
import { logger, redact, userHash } from './log.ts'
import { BOOTSTRAP_AUDIT_LOCK_KEY } from './lockKeys.ts'

export const SYSTEM_ACTOR = 'system'
// app_admins.added_by of the deployer seeded by bundle/auto_config.py, and the
// actor of that grant's audit row (recordBootstrapAdminSeeds)
export const BOOTSTRAP_ADDED_BY = 'auto-config'
export const AUDIT_HASH_KEY_ENV = 'APP_AUDIT_HASH_KEY'
export const KEYED_HASH_PREFIX = 'h2:'
export const AUDIT_DETAILS_MAX_CHARS = 4000
const TARGET_MAX_CHARS = 200
const STRING_MAX_CHARS = 500

// the pg client / transaction the mutation runs on (only `query` is used)
interface AuditClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> // pg rows are untyped
}
interface HashOpts {
  key?: string
}

// Read once, at boot: the secret does not change under a running process.
const BOOT_KEY = normKey(process.env[AUDIT_HASH_KEY_ENV])

function normKey(v: unknown): string {
  return typeof v === 'string' && v.trim() ? v : ''
}

/** The audit hash of an e-mail: keyed ('h2:…') with a key, legacy without; null without an e-mail. */
export function auditHash(email?: unknown, { key = BOOT_KEY }: HashOpts = {}): string | null {
  if (!email || typeof email !== 'string') return null
  const k = normKey(key)
  if (!k) return userHash(email)
  return KEYED_HASH_PREFIX + createHmac('sha256', k).update(email.trim().toLowerCase()).digest('hex').slice(0, 12)
}

let keyWarned = false
/** Logs, once per process, that the audit hash is not keyed. Never prints a key. */
export function warnIfNoAuditHashKey({ key = BOOT_KEY, log = logger }: { key?: string; log?: { warn(msg: string): unknown } } = {}): boolean {
  if (keyWarned || normKey(key)) return false
  keyWarned = true
  log.warn(
    `${AUDIT_HASH_KEY_ENV} is not set: admin_audit actor hashes use the legacy unsalted scheme, ` +
      'reversible by dictionary. Wire the app secret (bundle/optional/audit-hash-key-secret.yml.example).'
  )
  return true
}
warnIfNoAuditHashKey()

/** The stored actor: a hash of the e-mail, 'system' for the sweep. */
export function actorHash(email?: unknown, opts: HashOpts = {}): string {
  if (email === SYSTEM_ACTOR) return SYSTEM_ACTOR
  return auditHash(email, opts) || 'unknown'
}

/** An admin principal as an audit target: user e-mails hashed, group names kept. */
export function principalTarget(principal: unknown, kind?: unknown, opts: HashOpts = {}): string {
  return kind === 'group' ? `group:${String(principal).slice(0, TARGET_MAX_CHARS - 6)}` : `user:${auditHash(principal, opts) || 'unknown'}`
}

/** Every target the same principal may carry: the current scheme first, then the legacy one. */
export function principalTargetCandidates(principal: unknown, kind?: unknown, opts: HashOpts = {}): string[] {
  const current = principalTarget(principal, kind, opts)
  const legacy = principalTarget(principal, kind, { key: '' })
  return current === legacy ? [current] : [current, legacy]
}

function clean(v: unknown, depth = 0): unknown {
  if (v == null || typeof v === 'boolean') return v ?? null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') return redact(v).slice(0, STRING_MAX_CHARS)
  if (depth >= 3) return null
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => clean(x, depth + 1))
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v).slice(0, 30)) out[redact(k).slice(0, 60)] = clean(x, depth + 1)
    return out
  }
  return null
}

/** JSON-safe, redacted, capped details. Over the cap: a marker instead of a cut JSON. */
export function cleanDetails(details?: unknown): Record<string, unknown> {
  const out = (clean(details && typeof details === 'object' ? details : {}) || {}) as Record<string, unknown> // an object in gives an object out
  const text = JSON.stringify(out)
  if (text.length <= AUDIT_DETAILS_MAX_CHARS) return out
  return { truncated: true, keys: Object.keys(out).slice(0, 30) }
}

/** Writes one audit row on `c` (the mutation's transaction). */
export async function recordAdminAction(
  c: AuditClient,
  actorEmail: unknown,
  { action, target = null, details = {} }: { action: unknown; target?: unknown; details?: unknown }
): Promise<void> {
  await c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ($1, $2, $3, $4::jsonb)`, [
    actorHash(actorEmail),
    String(action),
    target == null ? null : redact(String(target)).slice(0, TARGET_MAX_CHARS),
    JSON.stringify(cleanDetails(details)),
  ])
}

// ---- the deploy's first-admin seed -------------------------------------------------
// bundle/auto_config.py seeds the deployer into app_admins (added_by
// BOOTSTRAP_ADDED_BY) BEFORE the app is published: on a first install neither
// the ai_prism schema nor admin_audit (migration 0007) exist yet, and the job
// does not hold the audit key. So the app records that grant here, right after
// its migrations (db.js ensureSchema), in a transaction with the admin flag and
// no user identity. Idempotent: one row per (principal, granted_at; a NULL
// created_at counts as one value), whatever
// hash scheme an earlier boot used; a deployer removed and seeded again by a
// later deploy is a new grant, so a new row. Before 0007 exists: nothing (the
// next boot writes it). The advisory lock keeps two booting instances from
// writing the same row twice. Returns the number of rows written.

function workspaceHost(env: Record<string, string | undefined> = process.env): string | null {
  const raw = String(env.DATABRICKS_HOST || '').trim()
  if (!raw) return null
  try {
    return new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).host
  } catch {
    return null
  }
}

export async function recordBootstrapAdminSeeds(
  c: AuditClient,
  { key = BOOT_KEY, env = process.env }: { key?: string; env?: Record<string, string | undefined> } = {}
): Promise<number> {
  const t = await c.query(`SELECT to_regclass('admin_audit') AS t`)
  if (!t.rows[0]?.t) return 0
  await c.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_AUDIT_LOCK_KEY])
  const seeds = await c.query(
    `SELECT principal, kind, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS granted_at
       FROM app_admins WHERE added_by = $1 ORDER BY created_at, principal`,
    [BOOTSTRAP_ADDED_BY]
  )
  let written = 0
  for (const s of seeds.rows) {
    const kind = s.kind === 'group' ? 'group' : 'user'
    const targets = principalTargetCandidates(s.principal, kind, { key })
    // the raw admin_audit read is closed to the admin flag (0046): the boot path has no identity, so it asks the
    // identity-less definer function (fixed action 'admins.add', actor BOOTSTRAP_ADDED_BY)
    const seen = await c.query(`SELECT aip_admin_bootstrap_seen($1::text[], $2) AS seen`, [targets, s.granted_at])
    if (seen.rows[0]?.seen === true) continue
    await c.query(`INSERT INTO admin_audit (actor_hash, action, target, details) VALUES ($1, 'admins.add', $2, $3::jsonb)`, [
      BOOTSTRAP_ADDED_BY,
      targets[0]!.slice(0, TARGET_MAX_CHARS), // principalTargetCandidates always returns at least one
      JSON.stringify(cleanDetails({ source: BOOTSTRAP_ADDED_BY, kind, granted_at: s.granted_at, host: workspaceHost(env) })),
    ])
    written++
  }
  return written
}

// ---- keyset cursor of GET /api/admin/audit ---------------------------------------
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/

/** Opaque cursor for the row after which the next page starts. */
export function encodeCursor({ at, id }: { at: Date | string | number; id: unknown }): string {
  const iso = at instanceof Date ? at.toISOString() : new Date(at).toISOString()
  return Buffer.from(JSON.stringify({ at: iso, id: String(id) })).toString('base64url')
}

/** { at, id } or null when the cursor is not one of ours. */
export function decodeCursor(cursor?: unknown): { at: string; id: string } | null {
  if (typeof cursor !== 'string' || !cursor || cursor.length > 200) return null
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!v || typeof v.at !== 'string' || !ISO_RE.test(v.at) || Number.isNaN(Date.parse(v.at))) return null
    if (typeof v.id !== 'string' || !/^\d{1,19}$/.test(v.id)) return null
    return { at: v.at, id: v.id }
  } catch {
    return null
  }
}

// ---- which admin routes mutate, and what they record ---------------------------------
// Every route behind requireAdmin that is not a plain read is listed here with
// the action(s) its db function records (null = no mutation). Routes where an
// admin can change org-wide rows without requireAdmin (global templates and
// skills) are listed too. server/settingsAudit.test.js fails when an admin
// route is missing, and proves each action is written in the mutation's
// transaction.
export const ADMIN_MUTATION_ROUTES = Object.freeze({
  'POST /api/admins': 'admins.add',
  'DELETE /api/admins/:principal': 'admins.remove',
  'PUT /api/admin/mcp-catalog/:name': 'mcp_catalog.upsert',
  'DELETE /api/admin/mcp-catalog/:name': 'mcp_catalog.delete',
  'PUT /api/admin/mcp-catalog/:name/tool-classes/:tool': 'mcp_catalog.tool_class',
  'POST /api/admin/mcp-catalog/inspect': null, // read-only probe of a service
  'PUT /api/admin/oauth-connection': 'oauth_connection.update',
  'POST /api/admin/oauth-connection/verify': null, // probe: one token-endpoint call with an invalid code; records only the endpoint's health, no setting
  'POST /api/admin/web-search/verify': null, // probe: one search against the named chain entry; writes a usage row only, no setting
  // Unity Catalog skills (SK1): each db function writes its row in the mutation's own transaction
  'PUT /api/admin/uc-skills/sources': 'uc_skills.sources',
  'POST /api/admin/uc-skills/release': ['uc_skill.release', 'uc_skill.rerelease'],
  'DELETE /api/admin/uc-skills/:id': 'uc_skill.unrelease',
  'POST /api/admin/uc-skills/resync': 'uc_skill.changed',
  'PUT /api/admin/tool-policy/:key': 'tool_policy.set',
  'POST /api/deck-templates/:id/scope': 'template.scope',
  'PUT /api/deck-templates/default': 'template.default',
  'PATCH /api/deck-templates/:id': ['template.update'], // only when the row is global
  'PATCH /api/deck-templates/:id/logos': ['template.update'], // only when the row is global
  'DELETE /api/deck-templates/:id': ['template.delete'], // only when the row is global
  'PUT /api/admin/model-endpoints/:endpointId': 'model_endpoints.upsert',
  'PUT /api/admin/model-endpoints-order': 'model_endpoints.reorder',
  'DELETE /api/admin/model-endpoints/:endpointId': 'model_endpoints.remove',
  'POST /api/admin/model-endpoints/:endpointId/restore': 'model_endpoints.restore',
  // a GET that writes: the first-open seed and the one-time stale-price cleanup
  'GET /api/admin/model-endpoints': ['model_endpoints.seed', 'model_endpoints.clear_prices'],
  'POST /api/skills': ['skill.upsert'], // only for scope 'global'
  'PUT /api/skills/:id': ['skill.upsert'],
  'POST /api/skills/upload': ['skill.upsert'],
  'DELETE /api/skills/:id': ['skill.delete'],
  'PUT /api/admin/settings': 'settings.update',
  'PUT /api/admin/tool-prices/:key': 'tool_price.set',
  // scheduled agents (W4-4d): decideAgent / writeAgentSettings write the row in the decision's own transaction
  'POST /api/admin/agents/:id/approve': 'agent.approve',
  'POST /api/admin/agents/:id/reject': 'agent.reject',
  'POST /api/admin/agents/:id/revoke': 'agent.revoke',
  'PUT /api/admin/agents/settings': 'agents.settings',
  // sched-t7 (scheduled tasks): server/db/schedulesAdmin.ts writes each row in the mutation's own transaction (ids, counts and lengths, never a reason or a name)
  'PUT /api/admin/schedules/settings': 'schedules.settings',
  // sched-g-t6: "Rotacionar chave agora" (incidents only); the route writes a 'started' row BEFORE the rotation (no row, no rotation) and an outcome row after it, never a key or a token
  'POST /api/admin/schedules/rotate-key': 'schedules.rotate_key',
  'POST /api/admin/schedules/:id/pause': 'schedule.pause',
  'POST /api/admin/schedules/:id/resume': 'schedule.resume',
  'POST /api/admin/schedule-owners/pause': 'schedule.pause_owner',
  'POST /api/admin/schedule-owners/resume': 'schedule.resume_owner',
  // agents-t4 (D3): aip_admin_decide_agent_share writes the decision, this audit row and the owner's notification in one transaction
  'POST /api/admin/agent-share-requests/:id/approve': 'agent.share.approve',
  'POST /api/admin/agent-share-requests/:id/reject': 'agent.share.reject',
  'POST /api/admin/agent-share-requests/:id/revoke': 'agent.share.revoke',
  // agents-t10 (A2A catalog): adminAgentCatalog.ts writes each row in the mutation's own transaction
  'POST /api/admin/agent-catalog': 'agent_catalog.register',
  'POST /api/admin/agent-catalog/:id/verify': 'agent_catalog.verify',
  'PUT /api/admin/agent-catalog/:id/enabled': ['agent_catalog.enable', 'agent_catalog.disable'],
  'DELETE /api/admin/agent-catalog/:id': 'agent_catalog.delete',
  // agents-t11 (A2A oauth2-user): the provider store writes each row in the mutation's own transaction
  'PUT /api/admin/a2a-oauth-providers/:id': 'a2a_oauth_provider.upsert',
  'DELETE /api/admin/a2a-oauth-providers/:id': 'a2a_oauth_provider.delete',
  // MCP Apps (W4-5): writeMcpAppsSetting writes the value and its audit row in one transaction
  'PUT /api/admin/mcp-apps/settings': 'mcp_apps.settings',
  // md-exfil T2: writeExternalAssetOrigins writes the allowlist and its audit row in one transaction
  'PUT /api/admin/egress/settings': 'egress.settings',
  // v2-scope routing T2: writeRoutingPolicyTx writes the policy and its audit row in one transaction
  'PUT /api/admin/model-routing': 'model_routing.update',
  // P6: writeWebSearchEngine writes the engine and its audit row in one transaction
  'PUT /api/admin/web-search/engine': 'web_search.engine',
  // item 28 (O2): the revoke, the owner's notification and this row in one transaction (server/db/adminShares.ts)
  'POST /api/admin/shares/:id/revoke': 'share.revoke',
  // a GET that writes: only a drill-down into one user (?user=) writes it, before the data is read (server/db/observability.ts recordUserView)
  'GET /api/admin/observability/activity': 'observability.user_view',
  'GET /api/admin/observability/meta': null,
  // White-label UI branding: saveUiBranding / resetUiBranding write the row and audit in one transaction
  'PUT /api/admin/branding': 'branding.update',
  'DELETE /api/admin/branding': 'branding.reset',
  'POST /api/admin/branding/extract-url': null, // AI Branding Agent extraction preview (no persisted mutation)
  'POST /api/admin/branding/extract-folder': null, // AI Branding Agent extraction preview (no persisted mutation)
})
