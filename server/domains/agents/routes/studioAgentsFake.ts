// Test-only: an in-memory StudioStore (server/db/studioAgentsApi.ts) with the rank rules of the real one (owner 3, editor member 2, user
// member 1, nobody 0; a stranger gets null, never a refusal). The SQL is proven on a real Postgres in server/db/studioAgentsApi.pg.test.ts;
// the route tests use this to pin the HTTP contract. Named without `.test` so tests/run.mjs does not collect it.
import { graphHash } from '../../../db/studioAgents.ts'
import type { StudioAgent, StudioAgentVersion } from '../../../db/studioAgents.ts'
import type { AgentSettings, Member, RunRow, StudioStore, Who } from '../../../db/studioAgentsApi.ts'
import type { ShareRequest } from '../../../db/agentSharing.ts'

export const OWNER = 'owner@example.com'
export const EDITOR = 'editor@example.com'
export const USER = 'user@example.com'
export const STRANGER = 'stranger@example.com'
export const ADMIN = 'admin@example.com'

export const EMPTY_GRAPH = { nodes: [], edges: [] }
/** A valid manual-trigger graph: trigger → reply. */
export const GOOD_GRAPH = {
  nodes: [
    { id: 't', type: 'trigger_manual', config: {} },
    { id: 'o', type: 'output_reply', config: { template: '{{input}}' } },
  ],
  edges: [{ source: 't', target: 'o' }],
}

export function fakeStore(over: Partial<AgentSettings> = {}) {
  let nextId = 1
  let nextRun = 1
  const agents = new Map<number, { agent: StudioAgent; members: Member[]; versions: StudioAgentVersion[]; broad: ShareRequest[] }>()
  const runs = new Map<number, RunRow & { runnerEmail: string }>()
  const calls: string[] = []
  const settings: AgentSettings = { studio: true, broadShare: true, catalog: true, wallBudgetMs: 570_000, ...over }
  const rankOf = (who: Who, id: number): 0 | 1 | 2 | 3 => {
    const a = agents.get(id)
    if (!a) return 0
    if (a.agent.ownerEmail === who.email) return 3
    const m = a.members.find((x) => x.kind === 'user' && x.principal === who.email)
    return m ? (m.role === 'editor' ? 2 : 1) : 0
  }
  const store: StudioStore & { calls: string[]; cfg: AgentSettings; agents: typeof agents; runs: typeof runs } = {
    calls,
    cfg: settings,
    agents,
    runs,
    async settings() {
      calls.push('settings')
      return settings
    },
    async list(who: Who) {
      return [...agents.values()].map((a) => ({ agent: a.agent, rank: rankOf(who, a.agent.id) })).filter((x) => x.rank > 0)
    },
    async create(who: Who, input: { name: string; description?: string; icon?: string | null; graph?: unknown }) {
      const mine = [...agents.values()].filter((a) => a.agent.ownerEmail === who.email).length
      if (mine >= 25) return 'limit' as const
      const id = nextId++
      const agent: StudioAgent = { id, ownerEmail: who.email, name: input.name, description: input.description ?? '', icon: input.icon ?? null, draftGraph: input.graph ?? EMPTY_GRAPH, revision: 1, publishedVersion: null, createdAt: 1, updatedAt: 1 }
      agents.set(id, { agent, members: [], versions: [], broad: [] })
      return agent
    },
    async get(who: Who, id: number) {
      const rank = rankOf(who, id)
      return rank ? { agent: agents.get(id)!.agent, rank, latestVersion: agents.get(id)!.versions.length } : null
    },
    async members(_who: Who, id: number) {
      return agents.get(id)?.members ?? []
    },
    async patch(who: Who, id: number, p: { name?: string; description?: string; icon?: string | null; revision: number }) {
      if (rankOf(who, id) < 2) return null
      const a = agents.get(id)!
      if (a.agent.revision !== p.revision) return 'conflict' as const
      a.agent = { ...a.agent, ...(p.name !== undefined ? { name: p.name } : {}), ...(p.description !== undefined ? { description: p.description } : {}), ...(p.icon !== undefined ? { icon: p.icon } : {}), revision: a.agent.revision + 1 }
      return a.agent
    },
    async remove(who: Who, id: number) {
      if (rankOf(who, id) < 3) return false
      return agents.delete(id)
    },
    async putGraph(who: Who, id: number, graph: unknown, baseVersion: number) {
      if (rankOf(who, id) < 2) return null
      const a = agents.get(id)!
      if (a.versions.length !== baseVersion) return 'conflict' as const
      const hash = graphHash(graph)
      const last = a.versions[a.versions.length - 1]
      if (last && last.graphHash === hash) return { version: last.version, graphHash: hash }
      const version = a.versions.length + 1
      a.versions.push({ id: version, agentId: id, version, graph, graphHash: hash, createdBy: who.email, createdAt: 1 })
      a.agent = { ...a.agent, draftGraph: graph }
      return { version, graphHash: hash }
    },
    async versions(who: Who, id: number) {
      const rank = rankOf(who, id)
      const a = agents.get(id)
      if (!a || !rank) return []
      return rank >= 2 ? a.versions : a.versions.filter((x) => x.version === a.agent.publishedVersion)
    },
    async version(who: Who, id: number, v: number) {
      return (await store.versions(who, id)).find((x) => x.version === v) ?? null
    },
    async publish(who: Who, id: number, o: { version: number; validate: (g: unknown) => { code: string; path: string }[] }) {
      if (rankOf(who, id) < 2) return null
      const a = agents.get(id)!
      const v = a.versions.find((x) => x.version === o.version)
      if (!v) return null
      const errs = o.validate(v.graph)
      if (errs.length) return { invalid: errs }
      a.agent = { ...a.agent, publishedVersion: v.version }
      return { version: v.version, graphHash: v.graphHash }
    },
    async duplicate(who: Who, id: number): Promise<StudioAgent | 'limit' | null> {
      const r = await store.runnable(who, id)
      if (!r) return null
      const graph = r.rank >= 2 ? r.agent.draftGraph : r.version?.graph
      if (graph === undefined) return null
      return store.create(who, { name: `${r.agent.name} (copy)`, description: r.agent.description, icon: r.agent.icon, graph })
    },
    async runnable(who: Who, id: number) {
      const rank = rankOf(who, id)
      if (!rank) return null
      const a = agents.get(id)!
      const version = a.versions.find((v) => v.version === a.agent.publishedVersion) ?? null
      return { agent: a.agent, rank, version }
    },
    async replaceMembers(who: Who, id: number, members: Member[]) {
      if (rankOf(who, id) < 3) return null
      agents.get(id)!.members = members
      return members
    },
    async startRun(who: Who, r: { agentId: number; version: number; trigger: 'manual' | 'chat' | 'test' }) {
      const id = nextRun++
      runs.set(id, { id, agentId: r.agentId, version: r.version, status: 'running', trigger: r.trigger, errorCode: null, steps: [], output: null, costUsd: null, startedAt: 1, finishedAt: null, runnerEmail: who.email })
      return id
    },
    async finishRun(who: Who, id: number, f: { status: RunRow['status']; steps: unknown[]; output: unknown; errorCode: string | null; costUsd: number | null }) {
      const r = runs.get(id)
      if (!r || r.runnerEmail !== who.email) return false
      Object.assign(r, { status: f.status, steps: f.steps, output: f.output, errorCode: f.errorCode, costUsd: f.costUsd, finishedAt: 2 })
      return true
    },
    async getRun(who: Who, id: number) {
      const r = runs.get(id)
      return r && r.runnerEmail === who.email ? r : null
    },
    async listRuns(who: Who, agentId: number) {
      return [...runs.values()].filter((r) => r.runnerEmail === who.email && r.agentId === agentId)
    },
    async requestBroad(who: Who, id: number, r: { version: number; scope: 'workspace' | 'account'; note?: string | null }) {
      if (rankOf(who, id) < 3) return null
      const a = agents.get(id)!
      if (!a.versions.some((v) => v.version === r.version)) return 'version_not_found' as const
      if (a.broad.some((b) => b.status === 'pending')) return 'pending_exists' as const
      const row: ShareRequest = { id: a.broad.length + 1, agentId: id, version: r.version, versionHash: a.versions.find((v) => v.version === r.version)!.graphHash, scope: r.scope, requestedBy: who.email, note: r.note ?? null, status: 'pending', reviewedAt: null, reason: null, createdAt: 1 }
      a.broad.push(row)
      return row
    },
    async listBroad(who: Who, id: number) {
      return rankOf(who, id) === 3 ? agents.get(id)!.broad : null
    },
    async withdrawBroad(who: Who, id: number, rid: number) {
      if (rankOf(who, id) < 3) return 'not_found' as const
      const row = agents.get(id)!.broad.find((b) => b.id === rid)
      if (!row) return 'not_found' as const
      if (row.status !== 'pending' && row.status !== 'approved') return 'not_pending' as const // an approved one is unshared by the owner (D101)
      row.status = 'withdrawn'
      return 'ok' as const
    },
  }
  return store
}
