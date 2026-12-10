// Studio agents (design-agents §6.3, migration 0043): the definition a user builds, its immutable published versions, who may use or edit it
// (members) and the runs of whoever invokes it. Access is decided by the database: every read and write here runs on a client bound to the
// caller's identity (withTx), and the rank functions aip_my_agent_ids(min_rank) / aip_my_agent_version_ids() back every policy:
//   rank 3 owner · 2 editor member · 1 run-only member (or an approved broad request, migration 0044) · 0 nobody (a 404 in the routes).
// A run always uses the INVOKER's identity; sharing an agent never shares data access.
import { createHash } from 'node:crypto'
import type { DbClient } from './pool.ts'

export type AgentRank = 0 | 1 | 2 | 3
export type MemberKind = 'user' | 'group'
export type MemberRole = 'editor' | 'user'
export type RunTrigger = 'manual' | 'chat' | 'test'
export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'awaiting_approval'

export interface StudioAgent {
  id: number
  ownerEmail: string
  name: string
  description: string
  icon: string | null
  draftGraph: unknown
  revision: number
  publishedVersion: number | null
  createdAt: number
  updatedAt: number
}
export interface StudioAgentVersion {
  id: number
  agentId: number
  version: number
  graph: unknown
  graphHash: string
  createdBy: string
  createdAt: number
}
export interface StudioRun {
  id: number
  agentId: number | null
  version: number | null
  status: RunStatus
}

const ms = (v: unknown): number => (v ? new Date(v as string).getTime() : 0)

function shapeAgent(r: any): StudioAgent {
  return {
    id: Number(r.id),
    ownerEmail: r.owner_email,
    name: r.name,
    description: r.description,
    icon: r.icon ?? null,
    draftGraph: r.draft_graph,
    revision: r.revision,
    publishedVersion: r.published_version ?? null,
    createdAt: ms(r.created_at),
    updatedAt: ms(r.updated_at),
  }
}
function shapeVersion(r: any): StudioAgentVersion {
  return { id: Number(r.id), agentId: Number(r.agent_id), version: r.version, graph: r.graph, graphHash: r.graph_hash, createdBy: r.created_by, createdAt: ms(r.created_at) }
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as object).sort()) if ((v as Record<string, unknown>)[k] !== undefined) out[k] = sortKeys((v as Record<string, unknown>)[k])
    return out
  }
  return v
}
/** sha256 (hex) of the canonical form of a graph: keys sorted at every level, array order kept (the ADR-0017 canonicalisation). */
export function graphHash(graph: unknown): string {
  return createHash('sha256').update(JSON.stringify(sortKeys(graph))).digest('hex')
}

export async function createStudioAgent(c: DbClient, ownerEmail: string, input: { name: string; description?: string; icon?: string | null }): Promise<StudioAgent> {
  const r = await c.query(`INSERT INTO studio_agents (owner_email, name, description, icon) VALUES (lower($1), $2, $3, $4) RETURNING *`, [ownerEmail, input.name, input.description ?? '', input.icon ?? null])
  return shapeAgent(r.rows[0])
}

/** The agent when the caller's rank is at least 1 (RLS decides), else null. */
export async function getStudioAgent(c: DbClient, id: number): Promise<StudioAgent | null> {
  const r = await c.query(`SELECT * FROM studio_agents WHERE id = $1`, [id])
  return r.rows[0] ? shapeAgent(r.rows[0]) : null
}

export async function listStudioAgents(c: DbClient): Promise<StudioAgent[]> {
  const r = await c.query(`SELECT * FROM studio_agents ORDER BY updated_at DESC, id DESC`)
  return r.rows.map(shapeAgent)
}

/** The caller's rank on an agent: 3 owner, 2 editor, 1 run-only, 0 none. Uses the same functions as the policies. */
export async function agentRank(c: DbClient, id: number): Promise<AgentRank> {
  const r = await c.query(
    `SELECT CASE WHEN $1::bigint = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[]) THEN 3
                 WHEN $1::bigint = ANY ((SELECT ai_prism.aip_my_agent_ids(2))::bigint[]) THEN 2
                 WHEN $1::bigint = ANY ((SELECT ai_prism.aip_my_agent_ids(1))::bigint[]) THEN 1 ELSE 0 END AS rank`,
    [id]
  )
  return r.rows[0].rank as AgentRank
}

/** Optimistic save of the draft: null when the revision moved (a conflict) or the caller may not edit. */
export async function saveDraft(c: DbClient, id: number, graph: unknown, expectedRevision: number): Promise<StudioAgent | null> {
  const r = await c.query(
    `UPDATE studio_agents SET draft_graph = $2::jsonb, revision = revision + 1, updated_at = now() WHERE id = $1 AND revision = $3 RETURNING *`,
    [id, JSON.stringify(graph), expectedRevision]
  )
  return r.rows[0] ? shapeAgent(r.rows[0]) : null
}

/** Freezes the current draft as the next version and makes it the published one (one transaction: the caller's withTx). */
export async function publishVersion(c: DbClient, id: number, createdBy: string): Promise<{ version: number; graphHash: string }> {
  const cur = await c.query(`SELECT draft_graph FROM studio_agents WHERE id = $1 FOR UPDATE`, [id])
  if (!cur.rows[0]) throw new Error('permission denied or studio agent not found')
  const hash = graphHash(cur.rows[0].draft_graph)
  const next = await c.query(`SELECT coalesce(max(version), 0) + 1 AS v FROM studio_agent_versions WHERE agent_id = $1`, [id])
  const version = next.rows[0].v as number
  await c.query(`INSERT INTO studio_agent_versions (agent_id, version, graph, graph_hash, created_by) VALUES ($1, $2, $3::jsonb, $4, lower($5))`, [id, version, JSON.stringify(cur.rows[0].draft_graph), hash, createdBy])
  const up = await c.query(`UPDATE studio_agents SET published_version = $2, updated_at = now() WHERE id = $1`, [id, version])
  if (!up.rowCount) throw new Error('permission denied: cannot publish')
  return { version, graphHash: hash }
}

/**
 * Saves a graph as the NEXT immutable version (design-agents §2: every save is a version), by compare-and-set on `baseVersion` = the latest version the
 * client holds (0 when it holds none). The draft follows (draft_graph = the latest saved graph; the metadata `revision` does not move). Saving what the
 * latest version already is makes no new one. The agent row is locked, so two saves from the same base cannot both win. Returns null for an unknown agent.
 */
export async function saveVersion(c: DbClient, id: number, graph: unknown, baseVersion: number, createdBy: string): Promise<{ version: number; graphHash: string } | 'conflict' | null> {
  const cur = await c.query(`SELECT id FROM studio_agents WHERE id = $1 FOR UPDATE`, [id])
  if (!cur.rows[0]) return null
  const last = await c.query(`SELECT version, graph_hash FROM studio_agent_versions WHERE agent_id = $1 ORDER BY version DESC LIMIT 1`, [id])
  const latest = (last.rows[0]?.version as number | undefined) ?? 0
  if (latest !== baseVersion) return 'conflict'
  const hash = graphHash(graph)
  if (last.rows[0] && last.rows[0].graph_hash === hash) return { version: latest, graphHash: hash }
  const version = latest + 1
  await c.query(`INSERT INTO studio_agent_versions (agent_id, version, graph, graph_hash, created_by) VALUES ($1, $2, $3::jsonb, $4, lower($5))`, [id, version, JSON.stringify(graph), hash, createdBy])
  await c.query(`UPDATE studio_agents SET draft_graph = $2::jsonb, updated_at = now() WHERE id = $1`, [id, JSON.stringify(graph)])
  return { version, graphHash: hash }
}

/** Pins an EXISTING version as the published one (it makes no version). The version's graph is returned for the caller to validate inside the transaction. */
export async function versionGraph(c: DbClient, id: number, version: number): Promise<{ graph: unknown; graphHash: string } | null> {
  const r = await c.query(`SELECT graph, graph_hash FROM studio_agent_versions WHERE agent_id = $1 AND version = $2`, [id, version])
  return r.rows[0] ? { graph: r.rows[0].graph, graphHash: r.rows[0].graph_hash } : null
}
export async function pinVersion(c: DbClient, id: number, version: number): Promise<boolean> {
  const up = await c.query(`UPDATE studio_agents SET published_version = $2, updated_at = now() WHERE id = $1`, [id, version])
  return (up.rowCount ?? 0) > 0
}

export async function listVersions(c: DbClient, agentId: number): Promise<StudioAgentVersion[]> {
  const r = await c.query(`SELECT * FROM studio_agent_versions WHERE agent_id = $1 ORDER BY version`, [agentId])
  return r.rows.map(shapeVersion)
}

export async function setMember(c: DbClient, agentId: number, m: { kind: MemberKind; principal: string; role: MemberRole }, addedBy: string): Promise<void> {
  await c.query(
    `INSERT INTO studio_agent_members (agent_id, kind, principal, role, added_by) VALUES ($1, $2, lower($3), $4, lower($5))
     ON CONFLICT (agent_id, kind, principal) DO UPDATE SET role = EXCLUDED.role`,
    [agentId, m.kind, m.principal, m.role, addedBy]
  )
}

/** Rows removed (0 when the caller is not the owner or the member does not exist). */
export async function removeMember(c: DbClient, agentId: number, kind: MemberKind, principal: string): Promise<number> {
  const r = await c.query(`DELETE FROM studio_agent_members WHERE agent_id = $1 AND kind = $2 AND principal = lower($3)`, [agentId, kind, principal])
  return r.rowCount ?? 0
}

export async function startRun(c: DbClient, r: { agentId: number; version: number; runnerEmail: string; trigger: RunTrigger; sessionId?: number | null }): Promise<StudioRun> {
  const q = await c.query(
    `INSERT INTO studio_agent_runs (agent_id, version, runner_email, trigger, session_id) VALUES ($1, $2, lower($3), $4, $5) RETURNING id, agent_id, version, status`,
    [r.agentId, r.version, r.runnerEmail, r.trigger, r.sessionId ?? null]
  )
  const x = q.rows[0]
  return { id: Number(x.id), agentId: Number(x.agent_id), version: x.version, status: x.status }
}

export interface RunStep {
  node?: string
  status?: string
  ms?: number
  /** design §6.10: the time the node was working / waiting; ms is their sum */
  activeMs?: number
  waitMs?: number
  code?: string
}
/** Only the metadata keys survive: node, status, ms, activeMs, waitMs, code. Anything else (a prompt, a tool argument or result) is dropped here and refused by the database. */
export function sanitizeSteps(steps: unknown[] | undefined): RunStep[] {
  const out: RunStep[] = []
  for (const raw of steps ?? []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const s = raw as Record<string, unknown>
    const e: RunStep = {}
    if (typeof s.node === 'string') e.node = s.node.slice(0, 64)
    if (typeof s.status === 'string') e.status = s.status
    if (typeof s.ms === 'number' && Number.isFinite(s.ms)) e.ms = Math.max(0, Math.round(s.ms))
    if (typeof s.activeMs === 'number' && Number.isFinite(s.activeMs)) e.activeMs = Math.max(0, Math.round(s.activeMs))
    if (typeof s.waitMs === 'number' && Number.isFinite(s.waitMs)) e.waitMs = Math.max(0, Math.round(s.waitMs))
    if (typeof s.code === 'string') e.code = s.code
    out.push(e)
  }
  return out
}

/** Steps carry codes and timings only (no payloads, see sanitizeSteps); the output stays with the runner. */
export async function finishRun(c: DbClient, id: number, f: { status: Exclude<RunStatus, 'running'>; steps?: unknown[]; output?: unknown; errorCode?: string | null; costUsd?: number | null }): Promise<boolean> {
  const r = await c.query(
    `UPDATE studio_agent_runs SET status = $2, steps = $3::jsonb, output = $4::jsonb, error_code = $5, cost_usd = $6, finished_at = now() WHERE id = $1`,
    [id, f.status, JSON.stringify(sanitizeSteps(f.steps)), f.output === undefined ? null : JSON.stringify(f.output), f.errorCode ?? null, f.costUsd ?? null]
  )
  return (r.rowCount ?? 0) > 0
}
