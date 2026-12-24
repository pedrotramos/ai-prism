// The Studio source of the agent catalog and of the chat tool (design-agents §6.1/§6.6, T5).
//
// It lists and resolves through the Studio store, so what exists for a caller is exactly what the policies of the store give her (owner, editor,
// run-only member, broad approval): an agent she cannot reach is not in the catalog and not a tool. It runs the T3 runner with the INVOKER's
// identity, the monotonic clock and what is left of the turn as the wall budget (never the owner's token: sharing an agent never shares data
// access). An approval request inside a chat tool call is declined at once: the invoker has no approval UI there, so an outward send is withheld.
// The usage of the call is tagged `studio_agent` for the length of the call only (the rest of the chat turn keeps its own kind).
import { validateGraph } from '../../../../shared/agentGraph.ts'
import { runGraph as realRunGraph } from '../agentFlow/runner.ts'
import type { RunDeps, RunEvent, RunResult } from '../agentFlow/runner.ts'
import { createStudioStore } from '../../../db/studioAgentsApi.ts'
import type { StudioStore } from '../../../db/studioAgentsApi.ts'
import { cardOf, defaultModelDeps, defaultModelId, defaultPrice, triggerOf } from '../routes/studioAgents.ts'
import { runErrorMessage } from '../studioAgentErrors.ts'
import { logger } from '../../../log.ts'
import { errCode } from './sources.ts'
import { AGENT_RESULT_CAP } from '../../../../shared/agents.ts'
import type { AgentCard, AgentKey, AgentToolResult } from '../../../../shared/agents.ts'
import type { AgentSourceAdapter, UserCtx } from './sources.ts'

type Tag = { kind: 'studio_agent'; agentId: number; runId: number }
export interface StudioSourceDeps {
  store?: StudioStore
  runGraph?: typeof realRunGraph
  /** a monotonic clock (ms); production is performance.now so a wall-clock step never moves a budget */
  now?: () => number
  modelDeps?: (model: string, who: { email: string; token: string }) => Pick<RunDeps, 'llm' | 'agent'> | Promise<Pick<RunDeps, 'llm' | 'agent'>>
  defaultModel?: (who: { email: string; token: string }) => string | Promise<string>
  tagUsage?: <T>(tag: Tag, fn: () => Promise<T>) => Promise<T>
  priceUsage?: (model: string, usage: { prompt_tokens: number; completion_tokens: number }) => number | null | Promise<number | null>
}

const MAX_STORED_OUTPUT_CHARS = 900_000 // the column holds 2,000,000 bytes of JSON text
const CANCELLED = { pt: 'A execução do agente foi cancelada.', en: 'The agent run was cancelled.', es: 'La ejecución del agente fue cancelada.' }
const coded = (code: string) => Object.assign(new Error(code), { code })

const idOf = (key: AgentKey): number | null => (key.startsWith('studio:') && /^[1-9][0-9]{0,14}$/.test(key.slice(7)) ? Number(key.slice(7)) : null)

/** Scoped to the call: the turn's ledger rows keep their own kind before and after it. */
async function chatTagUsage<T>(tag: Tag, fn: () => Promise<T>): Promise<T> {
  const { currentUsageScope, setUsageKind } = await import('../../../usage.ts')
  const { withUsageTags } = await import('../../../usageTags.ts')
  const prev = currentUsageScope()?.kind ?? null
  setUsageKind(tag.kind)
  try {
    return await withUsageTags({ ai_prism_run_kind: tag.kind, ai_prism_agent_id: String(tag.agentId), ai_prism_agent_run_id: String(tag.runId) }, fn)
  } finally {
    setUsageKind(prev)
  }
}

export function createStudioSource(deps: StudioSourceDeps = {}): AgentSourceAdapter {
  const store = deps.store ?? createStudioStore()
  const runGraph = deps.runGraph ?? realRunGraph
  const now = deps.now ?? (() => performance.now())
  const who = (c: UserCtx) => ({ email: c.email, token: c.token })
  /** The switches as the caller reads them. A failed read is OFF for the Studio and the catalog (fail closed), logged once by code. */
  async function switches(c: UserCtx) {
    try {
      return await store.settings(who(c))
    } catch (e) {
      logger.warn(`studio agents: settings unreadable, treated as off (code=${errCode(e)})`)
      return null
    }
  }

  async function runnable(c: UserCtx, key: AgentKey) {
    const id = idOf(key)
    if (id === null) return null
    const s = await switches(c)
    if (!s || !s.studio || !s.catalog) return null
    const target = await store.runnable(who(c), id)
    return target && target.version ? { id, target, version: target.version } : null
  }

  return {
    source: 'studio',

    async catalogEnabled(c) {
      return (await store.settings(who(c))).catalog // a rejected read is the registry's to fail closed
    },

    async list(c) {
      const s = await switches(c)
      if (!s || !s.studio || !s.catalog) return []
      const rows = await store.list(who(c))
      // only what she can run: an agent with no published version has nothing to call
      return rows.filter((r) => r.agent.publishedVersion !== null && r.rank > 0).map((r) => cardOf(r.agent, r.rank as 1 | 2 | 3))
    },

    async resolve(c, key): Promise<AgentCard | null> {
      const hit = await runnable(c, key)
      return hit ? cardOf(hit.target.agent, hit.target.rank as 1 | 2 | 3) : null
    },

    async invoke(c, key, input, opts): Promise<AgentToolResult> {
      const id = idOf(key)
      if (id === null) throw coded('not_found')
      const settings = await switches(c)
      if (settings && !settings.studio) throw coded('agents_disabled')
      // the global switch (and an unreadable one): refused before any run row, model call or token is spent (a direct call, or a stale ref)
      if (!settings || !settings.catalog) return { text: runErrorMessage('agents_disabled', c.lang), meta: { source: 'studio', key, state: 'unavailable' }, untrusted: true }
      const target = await store.runnable(who(c), id)
      if (!target) throw coded('not_found')
      if (!target.version) throw coded('not_published')
      const version = target.version
      const graph = version.graph
      const trigger = triggerOf(graph)
      const verdict = validateGraph(graph, { trigger })
      const meta = { source: 'studio' as const, key, version: version.version }
      if (!verdict.ok) return { text: runErrorMessage('invalid_graph', c.lang), meta, untrusted: true }

      const runId = await store.startRun(who(c), { agentId: id, version: version.version, trigger: 'chat' })
      let result: RunResult | null = null
      let model = ''
      let status: 'succeeded' | 'failed' | 'cancelled' = 'failed'
      let errorCode: string | undefined = 'internal_error'
      let output = ''
      let costUsd: number | null = null
      try {
        model = await (deps.defaultModel ?? defaultModelId)(who(c))
        const modelDeps = await (deps.modelDeps ?? defaultModelDeps)(model, who(c))
        const runDeps: RunDeps = { now, ...modelDeps, requestApproval: async () => 'reject' }
        const onEvent = (e: RunEvent) => {
          if (e.type === 'step.start') opts.onProgress({ step: e.nodeId, status: 'start' })
          else if (e.type === 'step.end') opts.onProgress({ step: e.nodeId, status: e.status === 'error' ? 'error' : 'end' })
        }
        const wallBudgetMs = Math.max(1, Math.min(settings.wallBudgetMs, Math.floor(opts.deadline - Date.now())))
        result = await (deps.tagUsage ?? chatTagUsage)({ kind: 'studio_agent', agentId: id, runId }, () =>
          runGraph(graph, { trigger, input: input.message, ctx: { email: c.email, token: c.token, lang: c.lang }, deps: runDeps, wallBudgetMs, signal: opts.signal, onEvent })
        )
        status = result.status === 'rejected' ? 'failed' : result.status
        errorCode = result.errorCode ?? (result.status === 'rejected' ? 'rejected' : undefined)
        output = result.output ?? ''
      } catch (e) {
        logger.warn(`studio agents: chat tool run failed (agent=${id} run=${runId} code=${errCode(e)})`) // the message can carry a host, a path or a credential: only a code is logged
      }
      try {
        costUsd = await (deps.priceUsage ?? defaultPrice)(model, result?.usage ?? { prompt_tokens: 0, completion_tokens: 0 })
      } catch {
        costUsd = null
      }
      const steps = (result?.steps ?? []).map((s) => ({ node: s.nodeId, status: s.status, ms: s.ms, ...(s.errorCode && /^[a-z_0-9.]{1,64}$/.test(s.errorCode) ? { code: s.errorCode } : {}) }))
      await store
        .finishRun(who(c), runId, {
          status,
          steps,
          output: { text: output.slice(0, MAX_STORED_OUTPUT_CHARS), truncated: !!result?.truncated || output.length > MAX_STORED_OUTPUT_CHARS, artifacts: (result?.artifacts ?? []).map((x) => ({ kind: x.kind, title: x.title })) },
          errorCode: errorCode ?? null,
          costUsd,
        })
        .catch((e) => logger.warn(`studio agents: finishing the run row failed (agent=${id} run=${runId} code=${errCode(e)})`))
      const text = status === 'succeeded' ? output : status === 'cancelled' ? CANCELLED[c.lang] ?? CANCELLED.pt : runErrorMessage(errorCode, c.lang)
      return { text: text.slice(0, AGENT_RESULT_CAP.studio), meta: { ...meta, runId, ...(costUsd !== null ? { costUsd } : {}) }, untrusted: true }
    },
  }
}
