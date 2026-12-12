// The persistence behind the Studio routes (design-agents §6.2 / T4): one store per audience, each method one transaction that runs AS the
// caller (withTx sets app.user_email, app.user_groups and, for the admin queue only, app.is_admin), so the policies of migrations 0043 and
// 0044 decide what exists for her. A caller with no rank on an agent gets `null` (the routes answer 404): a stranger and a missing id are
// the same answer. The rank is also asked explicitly (aip_my_agent_ids, the function the policies use) so a method never relies on a policy
// alone for its meaning. A run always uses the INVOKER's identity; nothing here reads another user's run, chat or output.
import { withTx } from './pool.ts'
import type { DbClient } from './pool.ts'
import { studioAgentsLockName } from '../lockKeys.ts'
import { agentRank, createStudioAgent, getStudioAgent, graphHash, listVersions, pinVersion, saveVersion, sanitizeSteps, startRun as dbStartRun, versionGraph } from './studioAgents.ts'
import type { AgentRank, MemberKind, MemberRole, RunStatus, RunTrigger, StudioAgent, StudioAgentVersion } from './studioAgents.ts'
import { decideShare, listNotifications, markNotificationRead, requestShare, unshareApprovedShare, withdrawShare } from './agentSharing.ts'
import type { DecideOutcome, ShareDecision, ShareRequest, ShareScope, ShareStatus, UserNotification } from './agentSharing.ts'

/** The caller as the routes know her: the e-mail and the OBO token withTx opens the transaction with. */
export interface Who {
  email: string
  token: string
}
/** Runs `fn` in one transaction as `who` (withTx in production; the PG test supplies its own with the same identity settings). */
export type Tx = <T>(who: Who, fn: (c: DbClient) => Promise<T>, o?: { admin?: boolean }) => Promise<T>
export const realTx: Tx = (who, fn, o) => withTx(who.email, who.token, fn, { admin: o?.admin === true })

export const MAX_AGENTS_PER_OWNER = 25
export const MAX_MEMBERS = 200
export const DEFAULT_WALL_BUDGET_MS = 570_000 // run 270 s active + 300 s waiting (design-agents §6.10), inside the 600 s turn ceiling
const WALL_BUDGET_RANGE: [number, number] = [30_000, 3_600_000]

export interface Member {
  kind: MemberKind
  principal: string
  role: MemberRole
}
export interface AgentSettings {
  studio: boolean
  broadShare: boolean
  catalog: boolean
  wallBudgetMs: number
}
export interface RunRow {
  id: number
  agentId: number | null
  version: number | null
  status: RunStatus
  trigger: RunTrigger
  errorCode: string | null
  steps: unknown[]
  output: unknown
  costUsd: number | null
  startedAt: number
  finishedAt: number | null
}
export interface Ranked {
  agent: StudioAgent
  rank: AgentRank
  /** the newest saved version (0 when none): what a client names as `baseVersion` on its next save. Only `get` fills it. */
  latestVersion?: number
}
export interface RunnableAgent {
  agent: StudioAgent
  rank: AgentRank
  /** the version the caller runs: the published one (a run-only user's, or the broad-approved one); null when there is none */
  version: StudioAgentVersion | null
}
export type PublishResult = { version: number; graphHash: string } | { invalid: { code: string; path: string }[] } | null
export type SaveResult = { version: number; graphHash: string } | 'conflict' | null

export interface StudioStore {
  settings(who: Who): Promise<AgentSettings>
  list(who: Who): Promise<Ranked[]>
  create(who: Who, input: { name: string; description?: string; icon?: string | null; graph?: unknown }): Promise<StudioAgent | 'limit'>
  get(who: Who, id: number): Promise<Ranked | null>
  members(who: Who, id: number): Promise<Member[]>
  patch(who: Who, id: number, p: { name?: string; description?: string; icon?: string | null; revision: number }): Promise<StudioAgent | 'conflict' | null>
  remove(who: Who, id: number): Promise<boolean>
  /** Every save is the next immutable version, by compare-and-set on the latest version the client holds (0 = none yet). */
  putGraph(who: Who, id: number, graph: unknown, baseVersion: number): Promise<SaveResult>
  versions(who: Who, id: number): Promise<StudioAgentVersion[]>
  version(who: Who, id: number, v: number): Promise<StudioAgentVersion | null>
  /** Pins an existing version as the published one (null: no such version or no edit rank); it never makes a version. */
  publish(who: Who, id: number, o: { version: number; validate: (graph: unknown) => { code: string; path: string }[] }): Promise<PublishResult>
  duplicate(who: Who, id: number): Promise<StudioAgent | 'limit' | null>
  runnable(who: Who, id: number): Promise<RunnableAgent | null>
  replaceMembers(who: Who, id: number, members: Member[]): Promise<Member[] | null>
  startRun(who: Who, r: { agentId: number; version: number; trigger: RunTrigger }): Promise<number>
  finishRun(who: Who, id: number, f: { status: Exclude<RunStatus, 'running'>; steps: unknown[]; output: unknown; errorCode: string | null; costUsd: number | null }): Promise<boolean>
  getRun(who: Who, id: number): Promise<RunRow | null>
  listRuns(who: Who, agentId: number): Promise<RunRow[]>
  requestBroad(who: Who, id: number, r: { version: number; scope: ShareScope; note?: string | null }): Promise<ShareRequest | 'pending_exists' | 'version_not_found' | null>
  listBroad(who: Who, id: number): Promise<ShareRequest[] | null>
  withdrawBroad(who: Who, id: number, rid: number): Promise<'ok' | 'not_pending' | 'not_found'>
}

const ms = (v: unknown): number => (v ? new Date(v as string).getTime() : 0)
const shapeRun = (r: any): RunRow => ({
  id: Number(r.id),
  agentId: r.agent_id == null ? null : Number(r.agent_id),
  version: r.version ?? null,
  status: r.status,
  trigger: r.trigger,
  errorCode: r.error_code ?? null,
  steps: r.steps ?? [],
  output: r.output ?? null,
  costUsd: r.cost_usd == null ? null : Number(r.cost_usd),
  startedAt: ms(r.started_at),
  finishedAt: r.finished_at ? ms(r.finished_at) : null,
})
const shapeAgent = (r: any): StudioAgent => ({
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
})
const shapeRequest = (r: any): ShareRequest => ({
  id: Number(r.id),
  agentId: Number(r.agent_id),
  version: r.version,
  versionHash: r.version_hash,
  scope: r.scope,
  requestedBy: r.requested_by,
  note: r.note ?? null,
  status: r.status,
  reviewedAt: r.reviewed_at ? ms(r.reviewed_at) : null,
  reason: r.reason ?? null,
  createdAt: ms(r.created_at),
})

/** Only an explicit `false` turns a switch off (the app_tool_policy rule); a missing or junk value leaves it on. */
const on = (v: unknown): boolean => v !== false

/** What a run-only user may read of an agent: the version she can run (the member's published one, or the one a broad approval names), never a draft. */
async function runnableVersions(c: DbClient, id: number): Promise<StudioAgentVersion[]> {
  const r = await c.query(`SELECT * FROM studio_agent_versions WHERE agent_id = $1 AND id = ANY ((SELECT ai_prism.aip_my_agent_version_ids())::bigint[]) ORDER BY version DESC LIMIT 1`, [id])
  return r.rows.map((row) => ({ id: Number(row.id), agentId: Number(row.agent_id), version: row.version, graph: row.graph, graphHash: row.graph_hash, createdBy: row.created_by, createdAt: ms(row.created_at) }))
}

export function createStudioStore(tx: Tx = realTx): StudioStore {
  const ownedCount = async (c: DbClient, email: string) => Number((await c.query(`SELECT count(*) AS n FROM studio_agents WHERE owner_email = lower($1)`, [email])).rows[0].n)
  /** The cap check and the insert as one step per owner: a transaction-level advisory lock (same on every replica; RLS does not apply to it) is held to COMMIT, so a second create counts after the first has inserted. */
  async function insertAgent(c: DbClient, email: string, i: { name: string; description?: string; icon?: string | null; graph?: unknown }): Promise<StudioAgent | 'limit'> {
    await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [studioAgentsLockName(email.toLowerCase())])
    if ((await ownedCount(c, email)) >= MAX_AGENTS_PER_OWNER) return 'limit'
    const a = await createStudioAgent(c, email, { name: i.name, description: i.description, icon: i.icon })
    if (i.graph === undefined) return a
    const r = await c.query(`UPDATE studio_agents SET draft_graph = $2::jsonb WHERE id = $1 RETURNING *`, [a.id, JSON.stringify(i.graph)])
    return shapeAgent(r.rows[0])
  }

  const store: StudioStore = {
    async settings(who) {
      return tx(who, async (c) => {
        const r = await c.query(`SELECT key, value FROM app_settings WHERE key = ANY($1::text[])`, [['agent_studio_enabled', 'agent_broad_share_enabled', 'agents_catalog_enabled', 'agent_studio_wall_budget_ms']])
        const v = new Map<string, unknown>(r.rows.map((x: { key: string; value: unknown }) => [x.key, x.value]))
        const wall = v.get('agent_studio_wall_budget_ms')
        const wallOk = typeof wall === 'number' && Number.isFinite(wall) && wall >= WALL_BUDGET_RANGE[0] && wall <= WALL_BUDGET_RANGE[1]
        return { studio: on(v.get('agent_studio_enabled')), broadShare: on(v.get('agent_broad_share_enabled')), catalog: on(v.get('agents_catalog_enabled')), wallBudgetMs: wallOk ? Math.round(wall as number) : DEFAULT_WALL_BUDGET_MS }
      })
    },

    async list(who) {
      return tx(who, async (c) => {
        const r = await c.query(
          `SELECT a.*, CASE WHEN a.id = ANY ((SELECT ai_prism.aip_my_agent_ids(3))::bigint[]) THEN 3
                            WHEN a.id = ANY ((SELECT ai_prism.aip_my_agent_ids(2))::bigint[]) THEN 2 ELSE 1 END AS rank
             FROM studio_agents a
            WHERE a.id = ANY ((SELECT ai_prism.aip_my_agent_ids(1))::bigint[])
            ORDER BY a.updated_at DESC, a.id DESC`
        )
        return r.rows.map((x) => ({ agent: shapeAgent(x), rank: x.rank as AgentRank }))
      })
    },

    async create(who, input) {
      return tx(who, async (c) => {
        return insertAgent(c, who.email, input)
      })
    },

    async get(who, id) {
      return tx(who, async (c) => {
        const rank = await agentRank(c, id)
        if (!rank) return null
        const agent = await getStudioAgent(c, id)
        if (!agent) return null
        const latest = rank >= 2 ? await c.query(`SELECT coalesce(max(version), 0) AS v FROM studio_agent_versions WHERE agent_id = $1`, [id]) : null
        return { agent, rank, ...(latest ? { latestVersion: Number(latest.rows[0].v) } : {}) }
      })
    },

    async members(who, id) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 2) return []
        const r = await c.query(`SELECT kind, principal, role FROM studio_agent_members WHERE agent_id = $1 ORDER BY kind, principal`, [id])
        return r.rows as Member[]
      })
    },

    async patch(who, id, p) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 2) return null
        const r = await c.query(
          `UPDATE studio_agents SET name = coalesce($3, name), description = coalesce($4, description),
                  icon = CASE WHEN $5::boolean THEN $6 ELSE icon END, revision = revision + 1, updated_at = now()
            WHERE id = $1 AND revision = $2 RETURNING *`,
          [id, p.revision, p.name ?? null, p.description ?? null, p.icon !== undefined, p.icon ?? null]
        )
        return r.rows[0] ? shapeAgent(r.rows[0]) : ('conflict' as const)
      })
    },

    async remove(who, id) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 3) return false
        const r = await c.query(`DELETE FROM studio_agents WHERE id = $1 AND owner_email = lower($2)`, [id, who.email])
        return (r.rowCount ?? 0) > 0
      })
    },

    async putGraph(who, id, graph, baseVersion) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 2) return null
        return saveVersion(c, id, graph, baseVersion, who.email)
      })
    },

    async versions(who, id) {
      return tx(who, async (c) => {
        const rank = await agentRank(c, id)
        if (rank >= 2) return listVersions(c, id)
        return rank === 1 ? runnableVersions(c, id) : []
      })
    },

    async version(who, id, v) {
      return tx(who, async (c) => {
        const rank = await agentRank(c, id)
        if (!rank) return null
        const rows = rank >= 2 ? await listVersions(c, id) : await runnableVersions(c, id)
        return rows.find((x) => x.version === v) ?? null
      })
    },

    async publish(who, id, o) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 2) return null
        await c.query(`SELECT id FROM studio_agents WHERE id = $1 FOR UPDATE`, [id])
        const v = await versionGraph(c, id, o.version)
        if (!v) return null
        const errors = o.validate(v.graph)
        if (errors.length) return { invalid: errors }
        if (!(await pinVersion(c, id, o.version))) return null
        return { version: o.version, graphHash: v.graphHash }
      })
    },

    async runnable(who, id) {
      return tx(who, async (c) => {
        const rank = await agentRank(c, id)
        if (!rank) return null
        const agent = await getStudioAgent(c, id)
        if (!agent) return null
        // owner and editor run the published version; a run-only user the one the policies show her (the member's published version, or the
        // version a broad approval names): the highest of what she can read, which is never a draft
        const v =
          rank >= 2
            ? await c.query(`SELECT * FROM studio_agent_versions WHERE agent_id = $1 AND version = $2`, [id, agent.publishedVersion])
            : await c.query(`SELECT * FROM studio_agent_versions WHERE agent_id = $1 AND id = ANY ((SELECT ai_prism.aip_my_agent_version_ids())::bigint[]) ORDER BY version DESC LIMIT 1`, [id])
        const row = v.rows[0]
        const version: StudioAgentVersion | null = row ? { id: Number(row.id), agentId: Number(row.agent_id), version: row.version, graph: row.graph, graphHash: row.graph_hash, createdBy: row.created_by, createdAt: ms(row.created_at) } : null
        return { agent, rank, version }
      })
    },

    async duplicate(who, id) {
      const src = await store.runnable(who, id)
      if (!src) return null
      const graph = src.rank >= 2 ? src.agent.draftGraph : src.version?.graph
      if (graph === undefined || graph === null) return null
      return tx(who, async (c) => {
        return insertAgent(c, who.email, { name: `${src.agent.name.slice(0, 74)} (2)`, description: src.agent.description, icon: src.agent.icon, graph })
      })
    },

    async replaceMembers(who, id, members) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 3) return null
        await c.query(`DELETE FROM studio_agent_members WHERE agent_id = $1`, [id])
        for (const m of members) {
          await c.query(`INSERT INTO studio_agent_members (agent_id, kind, principal, role, added_by) VALUES ($1, $2, lower($3), $4, lower($5))`, [id, m.kind, m.principal, m.role, who.email])
        }
        const r = await c.query(`SELECT kind, principal, role FROM studio_agent_members WHERE agent_id = $1 ORDER BY kind, principal`, [id])
        return r.rows as Member[]
      })
    },

    async startRun(who, r) {
      return tx(who, async (c) => {
        if (!(await agentRank(c, r.agentId))) throw new Error('permission denied')
        return (await dbStartRun(c, { agentId: r.agentId, version: r.version, runnerEmail: who.email, trigger: r.trigger })).id
      })
    },

    async finishRun(who, id, f) {
      return tx(who, async (c) => {
        const r = await c.query(
          `UPDATE studio_agent_runs SET status = $3, steps = $4::jsonb, output = $5::jsonb, error_code = $6, cost_usd = $7, finished_at = now() WHERE id = $1 AND runner_email = lower($2)`,
          [id, who.email, f.status, JSON.stringify(sanitizeSteps(f.steps)), f.output === undefined || f.output === null ? null : JSON.stringify(f.output), f.errorCode, f.costUsd]
        )
        return (r.rowCount ?? 0) > 0
      })
    },

    async getRun(who, id) {
      return tx(who, async (c) => {
        const r = await c.query(`SELECT * FROM studio_agent_runs WHERE id = $1 AND runner_email = lower($2)`, [id, who.email])
        return r.rows[0] ? shapeRun(r.rows[0]) : null
      })
    },

    async listRuns(who, agentId) {
      return tx(who, async (c) => {
        const r = await c.query(`SELECT * FROM studio_agent_runs WHERE agent_id = $1 AND runner_email = lower($2) ORDER BY id DESC LIMIT 50`, [agentId, who.email])
        return r.rows.map(shapeRun)
      })
    },

    async requestBroad(who, id, r) {
      try {
        return await tx(who, async (c) => {
          if ((await agentRank(c, id)) < 3) return null
          const v = await c.query(`SELECT 1 FROM studio_agent_versions WHERE agent_id = $1 AND version = $2`, [id, r.version])
          if (!v.rows[0]) return 'version_not_found' as const
          return requestShare(c, { agentId: id, version: r.version, scope: r.scope, requestedBy: who.email, note: r.note ?? null })
        })
      } catch (e) {
        if ((e as { code?: string }).code === '23505') return 'pending_exists' // agent_share_one_pending
        throw e
      }
    },

    async listBroad(who, id) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 3) return null
        const r = await c.query(`SELECT * FROM agent_share_requests WHERE agent_id = $1 AND requested_by = lower($2) ORDER BY id DESC`, [id, who.email])
        return r.rows.map(shapeRequest)
      })
    },

    async withdrawBroad(who, id, rid) {
      return tx(who, async (c) => {
        if ((await agentRank(c, id)) < 3) return 'not_found' as const
        const r = await c.query(`SELECT status FROM agent_share_requests WHERE id = $1 AND agent_id = $2 AND requested_by = lower($3)`, [rid, id, who.email])
        if (!r.rows[0]) return 'not_found' as const
        // pending: withdrawn; approved: unshared by the owner (D101); rejected, withdrawn and revoked are final
        if (r.rows[0].status === 'approved') return (await unshareApprovedShare(c, rid)) === 'unshared' ? ('ok' as const) : ('not_pending' as const)
        if (r.rows[0].status !== 'pending') return 'not_pending' as const
        return (await withdrawShare(c, rid)) ? ('ok' as const) : ('not_pending' as const)
      })
    },
  }
  return store
}

// ---- the admin queue (requireAdmin is the route's gate; the admin flag is opened here, per transaction) -----------------------------------
export interface AdminShareRow {
  id: number
  agentId: number
  /** null for a request that is no longer pending: the admin reads a definition only while she decides on it */
  agentName: string | null
  ownerLabel: string | null
  version: number
  versionHash: string
  scope: ShareScope
  note: string | null
  status: ShareStatus
  createdAt: number
  graph: unknown | null
}
export interface AdminShareStore {
  /** agent_broad_share_enabled: only an explicit false turns the queue off */
  broadShareEnabled(who: Who): Promise<boolean>
  listShareRequests(who: Who, status: ShareStatus): Promise<AdminShareRow[]>
  getShareRequest(who: Who, id: number): Promise<AdminShareRow | null>
  decideShare(who: Who, d: { id: number; decision: ShareDecision; expectedHash: string; reason: string | null }): Promise<DecideOutcome>
}
const shapeAdmin = (r: any): AdminShareRow => ({
  id: Number(r.id),
  agentId: Number(r.agent_id),
  agentName: r.agent_name ?? null,
  ownerLabel: r.owner_email ?? null,
  version: r.version,
  versionHash: r.version_hash,
  scope: r.scope,
  note: r.note ?? null,
  status: r.status,
  createdAt: ms(r.created_at),
  graph: r.graph ?? null,
})
const ADMIN_SELECT = `SELECT r.*, a.name AS agent_name, a.owner_email, v.graph
                        FROM agent_share_requests r
                        LEFT JOIN studio_agents a ON a.id = r.agent_id
                        LEFT JOIN studio_agent_versions v ON v.agent_id = r.agent_id AND v.version = r.version`

export function createAdminShareStore(tx: Tx = realTx): AdminShareStore {
  return {
    async broadShareEnabled(who) {
      return tx(who, async (c) => on((await c.query(`SELECT value FROM app_settings WHERE key = 'agent_broad_share_enabled'`)).rows[0]?.value))
    },
    async listShareRequests(who, status) {
      return tx(who, async (c) => (await c.query(`${ADMIN_SELECT} WHERE r.status = $1 ORDER BY r.id DESC LIMIT 200`, [status])).rows.map(shapeAdmin), { admin: true })
    },
    async getShareRequest(who, id) {
      return tx(who, async (c) => {
        const r = await c.query(`${ADMIN_SELECT} WHERE r.id = $1`, [id])
        return r.rows[0] ? shapeAdmin(r.rows[0]) : null
      }, { admin: true })
    },
    async decideShare(who, d) {
      // ONE call: the function locks the row, compares the hash, writes the decision, the audit row and the notification
      return tx(who, (c) => decideShare(c, { id: d.id, decision: d.decision, expectedHash: d.expectedHash, reason: d.reason }), { admin: true })
    },
  }
}

// ---- the bell ----------------------------------------------------------------------------------------------------------------------------
export interface NotificationStore {
  list(who: Who, o: { unreadOnly: boolean }): Promise<UserNotification[]>
  markRead(who: Who, id: number): Promise<boolean>
}
export function createNotificationStore(tx: Tx = realTx): NotificationStore {
  return {
    list: (who, o) => tx(who, (c) => listNotifications(c, { recipient: who.email, unreadOnly: o.unreadOnly })),
    markRead: (who, id) => tx(who, (c) => markNotificationRead(c, id, who.email)),
  }
}

export { graphHash }
