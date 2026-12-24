// Studio agents (item 11, design-agents §6.2 / T4): the builder's CRUD, versions, sharing and the run with its SSE events.
//
//   GET    /api/studio-agents/node-catalog            { version, categories, pickers, settings, nodes }
//   POST   /api/studio-agents/validate                { graph, trigger? } → { ok, errors }
//   GET    /api/studio-agents                         { mine: AgentCard[], shared: AgentCard[] }
//   POST   /api/studio-agents                         { name, description?, icon?, graph? } → 201 { id } | 409 agents_limit (25 per owner)
//   GET    /api/studio-agents/:id                     owner, editor → { agent, draftGraph, revision, latestVersion, publishedVersion, access, members? (owner) }
//   PATCH  /api/studio-agents/:id                     owner, editor { name?, description?, icon?, revision } → the agent | 409 conflict
//   DELETE /api/studio-agents/:id                     owner → 204
//   PUT    /api/studio-agents/:id/graph               owner, editor { graph, baseVersion } → { version, hash } | 409 version_conflict | 422 invalid_graph
//                                                     EVERY SAVE IS THE NEXT IMMUTABLE VERSION (design-agents §2), by compare-and-set on `baseVersion` = the latest version the
//                                                     client holds (0 when none). Saving what the latest version already is makes no new one. The draft follows; `revision` (PATCH)
//                                                     only moves with the metadata. An incomplete draft is legal; a wrong one is not. A save never publishes.
//   GET    /api/studio-agents/:id/versions[/:v]       owner, editor { versions, publishedVersion } | the version with its graph
//   POST   /api/studio-agents/:id/publish             owner, editor { version } → pins that EXISTING version → { publishedVersion, hash } | 404 | 422 (it makes no version)
//   POST   /api/studio-agents/:id/duplicate           anyone with access → 201 { id } (private to the caller; a run-only user copies the published version)
//   POST   /api/studio-agents/:id/run                 { input, version? } (version: owner and editor only: any saved version, the latest included) SSE: run.start{runId}, step.start{nodeId}, step.end{nodeId, ms, activeMs, waitMs, status, errorCode?, message?}, token{text},
//                                                     awaiting_approval{stepId, sends, waitLeftMs}, run.end{status, output, costUsd, errorCode?, message?, timing}
//   POST   /api/studio-agent-runs/:runId/{approval,cancel}   the runner only
//   GET    /api/studio-agents/:id/runs, GET /api/studio-agent-runs/:runId   the caller's own runs (never someone else's)
//   PUT    /api/studio-agents/:id/members             owner { members } (≤ 200, principals validated through SCIM with the owner's token)
//   POST|GET|DELETE /api/studio-agents/:id/broad-share-requests[/:rid]   owner: ask the admin queue to share with the workspace or the account; DELETE withdraws a pending request or unshares an approved one
//
// Access follows the database's rank (owner 3, editor 2, run-only user 1): a caller with no rank gets the same 404 not_found as for an id that
// does not exist (never a 403 that leaks existence); an editor on an owner-only route is 403 not_owner (she already knows the agent).
// Answers are { error, code } with one stable key; a thrown message is logged and never sent. The switches agent_studio_enabled and
// agent_broad_share_enabled (admin settings; only an explicit false turns one off) answer 404 agents_disabled.
// A run always uses the INVOKER's identity and token: sharing an agent never shares data access.
import { authed } from '../../../routes/authed.ts'
import type { Express, Request, RequestHandler, Response } from 'express'
import { auth as realAuth } from '../../../middleware/auth.ts'
import { ensureReady as realEnsureReady } from '../../../middleware/ensureReady.ts'
import { NODE_CATALOG, RUN_LIMIT_CAPS, RUN_LIMIT_DEFAULTS, MAX_NODES, MAX_EDGES, validateGraph } from '../../../../shared/agentGraph.ts'
import type { Graph, GraphError, RunTrigger } from '../../../../shared/agentGraph.ts'
import { agentToolFnName } from '../../../../shared/agents.ts'
import type { AgentCard, AgentKey } from '../../../../shared/agents.ts'
import { runGraph as realRunGraph } from '../agentFlow/runner.ts'
import type { RunDeps, RunEvent, RunResult } from '../agentFlow/runner.ts'
import { ScimUnavailableError, validatePrincipal as realValidatePrincipal } from '../../../principal.ts'
import { openSse, makeSend, startPing } from '../../../sse.ts'
import { asLang, runErrorMessage } from '../studioAgentErrors.ts'
import type { Lang } from '../studioAgentErrors.ts'
import { createStudioStore, MAX_MEMBERS } from '../../../db/studioAgentsApi.ts'
import type { Member, StudioStore, Who } from '../../../db/studioAgentsApi.ts'
import type { StudioAgent } from '../../../db/studioAgents.ts'
import type { ShareRequest } from '../../../db/agentSharing.ts'
import { errCode } from '../agents/sources.ts'
import { logger } from '../../../log.ts'
import { defaultToolPolicy } from '../defaultToolPolicy.ts'

type Loose = any
type Settings = Awaited<ReturnType<StudioStore['settings']>>

export const MAX_ACTIVE_RUNS_PER_USER = 3
export const MAX_RUN_INPUT_CHARS = 20_000
const MAX_STORED_OUTPUT_CHARS = 900_000 // the column holds 2,000,000 bytes of JSON text
const INCOMPLETE_DRAFT = new Set(['trigger_missing', 'output_missing', 'node_unreachable']) // legal in a draft, never in a published version

export interface StudioAgentRouteDeps {
  auth?: RequestHandler
  ensureReady?: typeof realEnsureReady
  store?: StudioStore
  validatePrincipal?: typeof realValidatePrincipal
  runGraph?: typeof realRunGraph
  /** the llm and agent deps of a run (the chat model loop with the invoker's tools); the default is built on first use */
  modelDeps?: (model: string, who: Who) => Pick<RunDeps, 'llm' | 'agent'> | Promise<Pick<RunDeps, 'llm' | 'agent'>>
  defaultModel?: (who: Who) => string | Promise<string>
  /** a monotonic clock (ms): the run budgets must not move when the wall clock steps */
  now?: () => number
  /** runs `fn` with the usage of the call tagged as an agent run (ledger kind and gateway usage_context) */
  tagUsage?: <T>(tag: { kind: 'studio_agent'; agentId: number; runId: number }, fn: () => Promise<T>) => Promise<T>
  priceUsage?: (model: string, usage: { prompt_tokens: number; completion_tokens: number }) => number | null
  toolPolicy?: (who: Who) => Promise<Record<string, boolean>>
  maxActiveRuns?: number
}

interface Live {
  email: string
  ac: AbortController
  pending: Map<string, (d: 'approve' | 'reject') => void>
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
const ID = /^[0-9]{1,15}$/

/** The numeric ids of the route (agent, run, request), taken from the params only when they are plain integers. */
function idTag(req: Request): string {
  const out: string[] = []
  for (const [k, n] of [['id', 'agent'], ['runId', 'run'], ['rid', 'request']] as const) {
    const v = String(req.params?.[k] ?? '')
    if (ID.test(v)) out.push(`${n}=${v}`)
  }
  return out.length ? ' ' + out.join(' ') : ''
}

function code(res: Response, status: number, c: string, extra: Record<string, unknown> = {}) {
  return res.status(status).json({ error: c, code: c, ...extra })
}
const notFound = (res: Response) => code(res, 404, 'not_found')

/** The trigger a graph is written for: a chat trigger node makes it a chat agent, anything else is validated as manual. */
export function triggerOf(graph: unknown): RunTrigger {
  const nodes = isObj(graph) && Array.isArray(graph.nodes) ? graph.nodes : []
  return nodes.some((n) => isObj(n) && n.type === 'trigger_chat') ? 'chat' : 'manual'
}
/** Errors that make a DRAFT wrong (an unknown node, a bad config, a cycle); a draft may still lack its trigger, an output or a path to one. */
function draftErrors(graph: unknown): GraphError[] {
  if (isObj(graph) && Array.isArray(graph.nodes) && Array.isArray(graph.edges) && graph.nodes.length === 0 && graph.edges.length === 0) return []
  return validateGraph(graph, { trigger: triggerOf(graph) }).errors.filter((e) => !INCOMPLETE_DRAFT.has(e.code))
}
const publishErrors = (graph: unknown): GraphError[] => validateGraph(graph, { trigger: triggerOf(graph) }).errors

const plain = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n)
export function cardOf(a: StudioAgent, rank: 1 | 2 | 3): AgentCard {
  const key = `studio:${a.id}` as AgentKey
  return {
    key,
    source: 'studio',
    subtype: 'studio',
    name: plain(a.name, 80),
    description: plain(a.description, 300),
    ...(a.icon ? { icon: a.icon } : {}),
    access: rank === 3 ? 'owner' : rank === 2 ? 'editor' : 'user',
    ...(rank < 3 ? { ownerLabel: a.ownerEmail } : {}),
    state: 'ready',
    streaming: false,
    runsAs: 'invoker',
    toolName: agentToolFnName(key),
    ...(a.publishedVersion ? { publishedVersion: a.publishedVersion } : {}),
    updatedAt: new Date(a.updatedAt || 0).toISOString(),
  }
}
const summary = (a: StudioAgent) => ({ id: a.id, name: a.name, description: a.description, icon: a.icon, revision: a.revision, publishedVersion: a.publishedVersion, updatedAt: new Date(a.updatedAt || 0).toISOString() })
const requestItem = (r: ShareRequest) => ({ id: r.id, version: r.version, scope: r.scope, status: r.status, note: r.note, reason: r.reason, createdAt: r.createdAt, reviewedAt: r.reviewedAt })

function langOf(req: Request): Lang {
  const body = isObj(req.body) ? req.body.lang : undefined
  if (typeof body === 'string') return asLang(body)
  return asLang(String(req.headers['accept-language'] ?? '').slice(0, 2).toLowerCase())
}

// ---- defaults, built on first use so that importing this module costs nothing -------------------------------------------------
export async function defaultModelDeps(model: string): Promise<Pick<RunDeps, 'llm' | 'agent'>> {
  const { makeModelDeps } = await import('../agentFlow/agentNode.ts')
  return makeModelDeps(model)
}
/** The model of a node with none: the caller's catalog (as the chat reads it) and what the workspace serves, never the cold static default. */
export async function defaultModelId(who: { email: string; token: string }): Promise<string> {
  const { resolveRunModel } = await import('../agentFlow/runModel.ts')
  return resolveRunModel(who)
}
async function defaultTagUsage<T>(tag: { kind: 'studio_agent'; agentId: number; runId: number }, fn: () => Promise<T>): Promise<T> {
  const { setUsageKind } = await import('../../../usage.ts')
  const { withUsageTags } = await import('../../../usageTags.ts')
  setUsageKind(tag.kind) // the request's ledger rows are 'studio_agent', not 'chat'
  return withUsageTags({ ai_prism_run_kind: tag.kind, ai_prism_agent_id: String(tag.agentId), ai_prism_agent_run_id: String(tag.runId) }, fn)
}
export async function defaultPrice(model: string, usage: { prompt_tokens: number; completion_tokens: number }): Promise<number | null> {
  const { priceUsage } = await import('../../../usage.ts')
  return priceUsage(model, usage)?.costUsd ?? null
}
export default function registerStudioAgentRoutes(app: Express, deps: StudioAgentRouteDeps = {}) {
  const auth = deps.auth ?? realAuth
  const ensureReady = deps.ensureReady ?? realEnsureReady
  const store = deps.store ?? createStudioStore()
  const validatePrincipal = deps.validatePrincipal ?? realValidatePrincipal
  const runGraph = deps.runGraph ?? realRunGraph
  const now = deps.now ?? (() => performance.now())
  const maxActive = deps.maxActiveRuns ?? MAX_ACTIVE_RUNS_PER_USER
  const live = new Map<number, Live>()
  const active = new Map<string, number>() // live runs (and starts in flight) per user

  type Ctx = { who: Who; settings: Settings }
  type Handler = (req: Request, res: Response, c: Ctx) => Promise<unknown>
  /**
   * The wrapper of every studio route: schema ready, the switch (404 agents_disabled, no other query), the failure mapping.
   * `broad` also needs agent_broad_share_enabled; `none` skips the switches (the run endpoints of a run that exists, notifications elsewhere).
   */
  const route =
    (what: string, gate: 'studio' | 'broad', fn: Handler): RequestHandler =>
    async (req, res) => {
      try {
        const who = { email: authed(req).email, token: authed(req).token }
        await ensureReady(authed(req))
        const settings = await store.settings(who)
        if (!settings.studio || (gate === 'broad' && !settings.broadShare)) return code(res, 404, 'agents_disabled')
        await fn(req, res, { who, settings })
      } catch (e) {
        if (e instanceof ScimUnavailableError) return code(res, 503, 'scim_unavailable')
        logger.warn(`studio agents: ${what} failed (err=${errCode(e)}${idTag(req)})`)
        if (!res.headersSent) code(res, 500, 'internal_error')
        else if (!res.writableEnded) res.end()
      }
    }

  const idOf = (req: Request): number | null => (ID.test(String(req.params.id)) ? Number(req.params.id) : null)
  /** The caller's rank on the agent, or the one 404 every refusal shares. `min` 2 also hides the agent from a run-only user. */
  async function need(req: Request, res: Response, who: Who, min: 1 | 2 | 3) {
    const id = idOf(req)
    const got = id === null ? null : await store.get(who, id)
    if (id === null || !got || got.rank < Math.min(min, 2)) return void notFound(res)
    if (min === 3 && got.rank < 3) return void code(res, 403, 'not_owner')
    return { id, ...got }
  }

  // ---- catalog and validation ------------------------------------------------------------------------------------------------------
  app.get('/api/studio-agents/node-catalog', auth, route('node-catalog', 'studio', async (_req, res, { who }) => {
    const policy = await (deps.toolPolicy ?? defaultToolPolicy)(who).catch(() => ({}) as Record<string, boolean>)
    const { TOOL_GROUP_KEYS } = await import('../../chat/tools.ts')
    const tools = (TOOL_GROUP_KEYS as string[]).map((key) => ({ key, disabled: policy[key] === false }))
    const nodes = Object.fromEntries(Object.entries(NODE_CATALOG.nodes).map(([type, n]) => [type, type === 'agent' && tools.every((t) => t.disabled) ? { ...n, disabled: true } : n]))
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({
      version: NODE_CATALOG.version,
      categories: NODE_CATALOG.categories,
      pickers: { tools },
      settings: { limits: RUN_LIMIT_DEFAULTS, caps: RUN_LIMIT_CAPS, maxNodes: MAX_NODES, maxEdges: MAX_EDGES, maxMembers: MAX_MEMBERS },
      nodes,
    })
  }))

  app.post('/api/studio-agents/validate', auth, route('validate', 'studio', async (req, res) => {
    const b = isObj(req.body) ? req.body : {}
    if (b.trigger !== undefined && b.trigger !== 'manual' && b.trigger !== 'chat') return code(res, 400, 'invalid_trigger')
    const trigger = (b.trigger as RunTrigger | undefined) ?? triggerOf(b.graph)
    res.json(validateGraph(b.graph, { trigger }))
  }))

  // ---- the agents ------------------------------------------------------------------------------------------------------------------
  app.get('/api/studio-agents', auth, route('list', 'studio', async (_req, res, { who }) => {
    const rows = await store.list(who)
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({
      mine: rows.filter((r) => r.rank === 3).map((r) => cardOf(r.agent, 3)),
      shared: rows.filter((r) => r.rank < 3 && r.rank > 0).map((r) => cardOf(r.agent, r.rank as 1 | 2)),
    })
  }))

  app.post('/api/studio-agents', auth, route('create', 'studio', async (req, res, { who }) => {
    const b = isObj(req.body) ? req.body : {}
    const name = typeof b.name === 'string' ? b.name.trim() : ''
    if (!name || name.length > 80) return code(res, 400, 'invalid_name')
    if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 500)) return code(res, 400, 'invalid_description')
    if (b.icon !== undefined && b.icon !== null && (typeof b.icon !== 'string' || b.icon.length > 64)) return code(res, 400, 'invalid_icon')
    if (b.graph !== undefined) {
      const errors = draftErrors(b.graph)
      if (errors.length) return code(res, 422, 'invalid_graph', { errors })
    }
    const made = await store.create(who, { name, description: b.description as string | undefined, icon: b.icon as string | null | undefined, graph: b.graph })
    if (made === 'limit') return code(res, 409, 'agents_limit')
    res.status(201).json({ id: made.id })
  }))

  app.get('/api/studio-agents/:id', auth, route('get', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 2)
    if (!a) return
    res.setHeader('Cache-Control', 'private, no-store')
    res.json({
      agent: cardOf(a.agent, a.rank as 2 | 3),
      access: a.rank === 3 ? 'owner' : 'editor',
      draftGraph: a.agent.draftGraph,
      revision: a.agent.revision,
      latestVersion: a.latestVersion ?? 0,
      publishedVersion: a.agent.publishedVersion,
      ...(a.rank === 3 ? { members: await store.members(who, a.id) } : {}),
    })
  }))

  app.patch('/api/studio-agents/:id', auth, route('patch', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 2)
    if (!a) return
    const b = isObj(req.body) ? req.body : {}
    if (!isInt(b.revision)) return code(res, 400, 'invalid_revision')
    if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim() || b.name.trim().length > 80)) return code(res, 400, 'invalid_name')
    if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 500)) return code(res, 400, 'invalid_description')
    if (b.icon !== undefined && b.icon !== null && (typeof b.icon !== 'string' || b.icon.length > 64)) return code(res, 400, 'invalid_icon')
    const out = await store.patch(who, a.id, { name: typeof b.name === 'string' ? b.name.trim() : undefined, description: b.description as string | undefined, icon: b.icon as string | null | undefined, revision: b.revision })
    if (out === 'conflict') return code(res, 409, 'conflict')
    if (!out) return notFound(res)
    res.json(summary(out))
  }))

  app.delete('/api/studio-agents/:id', auth, route('delete', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 3)
    if (!a) return
    if (!(await store.remove(who, a.id))) return notFound(res)
    res.status(204).end()
  }))

  app.put('/api/studio-agents/:id/graph', auth, route('put graph', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 2)
    if (!a) return
    const b = isObj(req.body) ? req.body : {}
    if (typeof b.baseVersion !== 'number' || !Number.isSafeInteger(b.baseVersion) || b.baseVersion < 0) return code(res, 400, 'invalid_base_version')
    const errors = draftErrors(b.graph)
    if (errors.length) return code(res, 422, 'invalid_graph', { errors })
    const out = await store.putGraph(who, a.id, b.graph, b.baseVersion)
    if (out === 'conflict') return code(res, 409, 'version_conflict')
    if (!out) return notFound(res)
    res.json({ version: out.version, hash: out.graphHash })
  }))

  // ---- versions --------------------------------------------------------------------------------------------------------------------
  // owner and editor read every version; a run-only user reads only the one she may run (§6.2), and not who made it
  app.get('/api/studio-agents/:id/versions', auth, route('versions', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 1)
    if (!a) return
    const rows = await store.versions(who, a.id)
    const full = a.rank >= 2
    res.json({ versions: rows.map((v) => ({ version: v.version, graphHash: v.graphHash, ...(full ? { createdBy: v.createdBy } : {}), createdAt: v.createdAt })), ...(full ? { publishedVersion: a.agent.publishedVersion } : {}) })
  }))

  app.get('/api/studio-agents/:id/versions/:v', auth, route('version', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 1)
    if (!a) return
    const n = /^[0-9]{1,9}$/.test(String(req.params.v)) ? Number(req.params.v) : 0
    if (n < 1) return code(res, 400, 'invalid_version')
    const v = await store.version(who, a.id, n)
    if (!v) return notFound(res)
    res.json({ version: v.version, graph: v.graph, graphHash: v.graphHash, ...(a.rank >= 2 ? { createdBy: v.createdBy } : {}), createdAt: v.createdAt })
  }))

  app.post('/api/studio-agents/:id/publish', auth, route('publish', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 2)
    if (!a) return
    const b = isObj(req.body) ? req.body : {}
    if (!isInt(b.version)) return code(res, 400, 'invalid_version')
    const out = await store.publish(who, a.id, { version: b.version, validate: publishErrors })
    if (!out) return notFound(res)
    if ('invalid' in out) return code(res, 422, 'invalid_graph', { errors: out.invalid })
    res.json({ publishedVersion: out.version, hash: out.graphHash })
  }))

  app.post('/api/studio-agents/:id/duplicate', auth, route('duplicate', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 1)
    if (!a) return
    const copy = await store.duplicate(who, a.id)
    if (copy === 'limit') return code(res, 409, 'agents_limit')
    if (!copy) return notFound(res)
    res.status(201).json({ id: copy.id })
  }))

  // ---- members ---------------------------------------------------------------------------------------------------------------------
  // A refusal names each row it is about: `errors: [{ index, kind, principal, code }]` (index in the submitted list, the principal as sent, capped), next
  // to the unchanged top-level `code`, so the dialog can mark the row. A good list answers `{ members }` and nothing else.
  type RowError = { index: number; kind?: unknown; principal?: string; code: string }
  const rowError = (index: number, m: unknown, c: string): RowError => {
    const o = isObj(m) ? m : {}
    return { index, ...(typeof o.kind === 'string' ? { kind: o.kind.slice(0, 16) } : {}), ...(typeof o.principal === 'string' ? { principal: o.principal.slice(0, 256) } : {}), code: c }
  }
  app.put('/api/studio-agents/:id/members', auth, route('members', 'studio', async (req, res, { who }) => {
    const a = await need(req, res, who, 3)
    if (!a) return
    const raw = isObj(req.body) ? req.body.members : undefined
    if (!Array.isArray(raw)) return code(res, 400, 'invalid_members')
    if (raw.length > MAX_MEMBERS) return code(res, 400, 'too_many_members')
    const shaped: { kind: 'user' | 'group'; principal: unknown; role: 'editor' | 'user' }[] = []
    const shapeErrors: RowError[] = []
    let roleRefused = false
    for (const [i, m] of raw.entries()) {
      if (!isObj(m) || (m.kind !== 'user' && m.kind !== 'group') || typeof m.principal !== 'string') shapeErrors.push(rowError(i, m, 'invalid_member'))
      else if (m.role !== 'editor' && m.role !== 'user') {
        roleRefused = true
        shapeErrors.push(rowError(i, m, 'invalid_role'))
      } else shaped.push({ kind: m.kind, principal: m.principal, role: m.role })
    }
    // a malformed entry is the caller's bug, not a verdict: the first kind of refusal found answers, with every entry of that kind named
    if (shapeErrors.length) return code(res, 400, shapeErrors.some((e) => e.code === 'invalid_member') ? 'invalid_member' : roleRefused ? 'invalid_role' : 'invalid_member', { errors: shapeErrors })
    // each principal is resolved in the workspace with the OWNER's token, six at a time (fail closed: an unverifiable principal is refused)
    const members = new Map<string, Member>()
    const refused: RowError[] = []
    const unverified: RowError[] = []
    for (let i = 0; i < shaped.length; i += 6) {
      const checked = await Promise.all(shaped.slice(i, i + 6).map((m) => validatePrincipal(m.kind, m.principal, who.token)))
      for (const [j, v] of checked.entries()) {
        const m = shaped[i + j]!
        if (v === 'unverified') unverified.push(rowError(i + j, m, 'scim_unavailable'))
        else if (v === 'invalid') refused.push(rowError(i + j, m, 'invalid_member'))
        else if (m.kind === 'user' && v === a.agent.ownerEmail) refused.push(rowError(i + j, m, 'owner'))
        else members.set(`${m.kind}:${v}`, { kind: m.kind, principal: v, role: m.role })
      }
    }
    // a row the owner can fix comes before one that only a retry can settle
    if (refused.length) return code(res, 400, 'invalid_member', { errors: refused })
    if (unverified.length) return code(res, 503, 'scim_unavailable', { errors: unverified })
    const out = await store.replaceMembers(who, a.id, [...members.values()])
    if (!out) return notFound(res)
    res.json({ members: out })
  }))

  // ---- broad shares (the admin approval queue) -------------------------------------------------------------------------------------
  const base = '/api/studio-agents/:id/broad-share-requests'
  app.post(base, auth, route('broad request', 'broad', async (req, res, { who }) => {
    const a = await need(req, res, who, 3)
    if (!a) return
    const b = isObj(req.body) ? req.body : {}
    if (b.scope !== 'workspace' && b.scope !== 'account') return code(res, 400, 'invalid_scope')
    if (!isInt(b.version)) return code(res, 400, 'invalid_version')
    if (b.note !== undefined && b.note !== null && (typeof b.note !== 'string' || b.note.length > 500)) return code(res, 400, 'invalid_note')
    const out = await store.requestBroad(who, a.id, { version: b.version, scope: b.scope, note: (b.note as string | null | undefined) ?? null })
    if (out === 'pending_exists') return code(res, 409, 'pending_exists')
    if (out === 'version_not_found') return code(res, 404, 'version_not_found')
    if (!out) return notFound(res)
    res.status(201).json({ requestId: out.id })
  }))
  app.get(base, auth, route('broad history', 'broad', async (req, res, { who }) => {
    const a = await need(req, res, who, 3)
    if (!a) return
    const rows = await store.listBroad(who, a.id)
    if (!rows) return notFound(res)
    res.json({ requests: rows.map(requestItem) })
  }))
  app.delete(`${base}/:rid`, auth, route('broad withdraw', 'broad', async (req, res, { who }) => {
    const a = await need(req, res, who, 3)
    if (!a) return
    if (!ID.test(String(req.params.rid))) return notFound(res)
    const out = await store.withdrawBroad(who, a.id, Number(req.params.rid))
    if (out === 'not_pending') return code(res, 409, 'not_pending') // rejected, withdrawn, revoked: final (a pending request is withdrawn and an approved one unshared by the owner, D101)
    if (out === 'not_found') return notFound(res)
    res.status(204).end()
  }))

  // ---- runs ------------------------------------------------------------------------------------------------------------------------
  const runItem = (r: Awaited<ReturnType<StudioStore['listRuns']>>[number]) => ({ id: r.id, agentId: r.agentId, version: r.version, status: r.status, trigger: r.trigger, errorCode: r.errorCode, costUsd: r.costUsd, startedAt: r.startedAt, finishedAt: r.finishedAt })
  app.get('/api/studio-agents/:id/runs', auth, route('runs', 'studio', async (req, res, { who }) => {
    const id = idOf(req)
    if (id === null) return notFound(res)
    const runs = await store.listRuns(who, id)
    // her own runs outlive her access; with neither runs nor rank the id is indistinguishable from a missing one
    if (!runs.length && !(await store.get(who, id))) return notFound(res)
    res.json({ runs: runs.map(runItem) })
  }))
  app.get('/api/studio-agent-runs/:runId', auth, route('run', 'studio', async (req, res, { who }) => {
    const run = ID.test(String(req.params.runId)) ? await store.getRun(who, Number(req.params.runId)) : null
    if (!run) return notFound(res)
    res.json({ ...runItem(run), steps: run.steps, output: run.output })
  }))

  /** The live run of the caller, or the one 404 a stranger, a finished run and a missing id share. */
  const mine = (req: Request, who: Who): Live | null => {
    const l = ID.test(String(req.params.runId)) ? live.get(Number(req.params.runId)) : undefined
    return l && l.email === who.email ? l : null
  }
  app.post('/api/studio-agent-runs/:runId/approval', auth, route('approval', 'studio', async (req, res, { who }) => {
    const l = mine(req, who)
    if (!l) return notFound(res)
    const b = isObj(req.body) ? req.body : {}
    if (b.decision !== 'approve' && b.decision !== 'reject') return code(res, 400, 'invalid_decision')
    const stepId = typeof b.stepId === 'string' && l.pending.has(b.stepId) ? b.stepId : l.pending.keys().next().value
    const resolve = stepId === undefined ? undefined : l.pending.get(stepId)
    if (!resolve || stepId === undefined) return code(res, 409, 'no_pending_approval')
    l.pending.delete(stepId)
    resolve(b.decision)
    res.json({ ok: true })
  }))
  app.post('/api/studio-agent-runs/:runId/cancel', auth, route('cancel', 'studio', async (req, res, { who }) => {
    const l = mine(req, who)
    if (!l) return notFound(res)
    l.ac.abort()
    res.json({ ok: true })
  }))

  app.post('/api/studio-agents/:id/run', auth, route('run', 'studio', async (req, res, { who, settings }) => {
    const a = await need(req, res, who, 1)
    if (!a) return
    const b = isObj(req.body) ? req.body : {}
    if (typeof b.input !== 'string' || !b.input || b.input.length > MAX_RUN_INPUT_CHARS) return code(res, 400, 'invalid_input')
    const target = await store.runnable(who, a.id)
    if (!target) return notFound(res)
    let version = target.version
    if (b.version !== undefined) {
      if (target.rank < 2) return code(res, 403, 'version_not_allowed')
      if (!isInt(b.version)) return code(res, 400, 'invalid_version')
      version = await store.version(who, a.id, b.version)
      if (!version) return code(res, 404, 'version_not_found')
    }
    if (!version) return code(res, 409, 'not_published')
    const trigger = triggerOf(version.graph)
    const verdict = validateGraph(version.graph, { trigger })
    if (!verdict.ok) return code(res, 422, 'invalid_graph', { errors: verdict.errors })
    // the slot is taken in the same synchronous step as the check: nothing is awaited between them, so simultaneous starts cannot all pass
    if ((active.get(who.email) ?? 0) >= maxActive) return code(res, 429, 'too_many_runs')
    active.set(who.email, (active.get(who.email) ?? 0) + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      const n = (active.get(who.email) ?? 1) - 1
      if (n > 0) active.set(who.email, n)
      else active.delete(who.email)
    }

    const lang = langOf(req)
    let runId: number
    try {
      runId = await store.startRun(who, { agentId: a.id, version: version.version, trigger: trigger === 'chat' ? 'test' : 'manual' })
    } catch (e) {
      release()
      throw e
    }
    const entry: Live = { email: who.email, ac: new AbortController(), pending: new Map() }
    live.set(runId, entry)
    openSse(res)
    const send = makeSend(res)
    const stopPing = startPing(res)
    let finished = false
    res.on('close', () => {
      if (!finished) entry.ac.abort() // the client left: nobody can approve, so stop spending
    })
    send({ type: 'run.start', runId })

    // from here on nothing may leave the run open: the row is finished, the slot released and a run.end sent whatever fails
    let model = ''
    let result: RunResult | null = null
    let status: 'succeeded' | 'failed' | 'cancelled' = 'failed'
    let errorCode: string | undefined = 'internal_error'
    let output = ''
    let costUsd: number | null = null
    let timing = { wallMs: 0, activeMs: 0, waitMs: 0, approvals: 0 }
    try {
      try {
        model = await (deps.defaultModel ?? defaultModelId)(who)
        const modelDeps = await (deps.modelDeps ?? defaultModelDeps)(model, who)
        const runDeps: RunDeps = {
          now,
          ...modelDeps,
          requestApproval: (r) =>
            new Promise((resolve) => {
              entry.pending.set(r.stepId, resolve)
              r.signal?.addEventListener('abort', () => entry.pending.delete(r.stepId), { once: true })
            }),
        }
        const onEvent = (e: RunEvent) => {
          if (e.type === 'step.start') send({ type: 'step.start', nodeId: e.nodeId })
          else if (e.type === 'step.end') send({ type: 'step.end', nodeId: e.nodeId, ms: e.ms, activeMs: e.activeMs, waitMs: e.waitMs, status: e.status, ...(e.errorCode ? { errorCode: e.errorCode, message: runErrorMessage(e.errorCode, lang) } : {}) })
          else send({ type: 'awaiting_approval', stepId: e.stepId, sends: e.sends, waitLeftMs: e.waitLeftMs })
        }
        result = await (deps.tagUsage ?? defaultTagUsage)({ kind: 'studio_agent', agentId: a.id, runId }, () =>
          runGraph(version.graph, { trigger, input: b.input as string, ctx: { email: who.email, token: who.token, lang }, deps: runDeps, wallBudgetMs: settings.wallBudgetMs, signal: entry.ac.signal, onEvent })
        )
        status = result.status === 'rejected' ? 'failed' : result.status
        errorCode = result.errorCode ?? (result.status === 'rejected' ? 'rejected' : undefined)
        output = result.output ?? ''
        timing = result.timing ?? timing
      } catch (e) {
        logger.warn(`studio agents: run failed (err=${errCode(e)} agent=${a.id} run=${runId})`) // the exception text can carry a host or a path: only its code or class is logged
      }
      try {
        costUsd = await (deps.priceUsage ?? defaultPrice)(model, result?.usage ?? { prompt_tokens: 0, completion_tokens: 0 })
      } catch {
        costUsd = null
      }
      // the stored step is a code and a timing, never a payload (the column refuses anything else)
      const steps = (result?.steps ?? []).map((s) => ({ node: s.nodeId, status: s.status, ms: s.ms, activeMs: s.activeMs, waitMs: s.waitMs, ...(s.errorCode && /^[a-z_0-9.]{1,64}$/.test(s.errorCode) ? { code: s.errorCode } : {}) }))
      logger.info('[studio] run_end', { status, steps: steps.length, ms: timing.wallMs, activeMs: timing.activeMs, waitMs: timing.waitMs, approvals: timing.approvals, code: errorCode ?? null })
      await store
        .finishRun(who, runId, {
          status,
          steps,
          output: { text: output.slice(0, MAX_STORED_OUTPUT_CHARS), truncated: !!result?.truncated || output.length > MAX_STORED_OUTPUT_CHARS, artifacts: (result?.artifacts ?? []).map((x) => ({ kind: x.kind, title: x.title })) },
          errorCode: errorCode ?? null,
          costUsd,
        })
        .catch((e) => logger.warn(`studio agents: finishing the run row failed (err=${errCode(e)} run=${runId})`))
    } finally {
      finished = true
      live.delete(runId)
      release()
      stopPing()
      if (output && status !== 'cancelled') send({ type: 'token', text: output })
      send({
        type: 'run.end',
        status,
        output,
        costUsd,
        truncated: !!result?.truncated,
        artifacts: result?.artifacts ?? [],
        timing,
        ...(errorCode ? { errorCode, message: runErrorMessage(errorCode, lang) } : {}),
      })
      res.end()
    }
  }))
}
