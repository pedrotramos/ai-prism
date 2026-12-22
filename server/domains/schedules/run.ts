// One unattended run of an approved agent (W4-4b): from a claimed run to a RunOutcome, with no browser.
//
// Identity (C-09, design-2-1.md §6.1, ADR-0031): the run is the OWNER's. The model, the tools, the MCP calls and Genie run with the owner's offline-grant
// token (`mintOwner`, ADR-0026), `withRunIdentity({ runAs: 'user' })` wraps the whole run, and the spend lands on the owner's meter as kind 'scheduled'
// (`runWithUsageScope`). There is NO fallback to the app's service principal and no switch back to it: a grant that cannot be minted fails the run
// (`grant_required` pauses the agent, `grant_unavailable` retries at the next slot). Claim, lease and finish stay on the scheduler identity (db/agentScheduler.ts).
// The caller (the scheduler, W4-4c)
// owns the claim, the lease row and the final bookkeeping; this function never writes agent_runs. It never stores or
// returns a message text: an outcome carries codes and ids only (LibreChat rule, design §1.8).
//
// Error codes (§1.8). Permanent (the scheduler disables the schedule at once): PERMANENT_RUN_ERRORS. Transient (they
// count toward the consecutive-failure threshold): sp_unavailable, gateway_error, timeout, lease_lost, lease_expired,
// db_error. Neither: cost_cap (the answer so far is committed with a notice) and shutdown (cancelled).
import { approvalHash } from '../agents/index.ts'
import type { AgentDefinition } from '../agents/index.ts'
import { getAgent } from '../../db/agents.ts'
import { listMcpCatalogRows } from '../../db/mcpCatalog.ts'
import { addMessage } from '../../db/messages.ts'
import { createSession } from '../../db/sessions.ts'
import { getToolPolicy } from '../../db/toolPolicy.ts'
import { buildMcpCatalog } from '../mcp/externalMcp.ts'
import { getUserModels, pickModelId } from '../../models.ts'
import { currentRunAs, withRunIdentity } from '../../runIdentity.ts'
import { sharedOfflineGrant } from './offlineGrant.ts'
import { grantDisposition } from './grantDispatch.ts'
import { TURN_MARGIN_MS } from './fireRuns.ts'
import type { GrantMint } from './grantDispatch.ts'
import { runTurnHeadless } from '../chat/turn.ts'
import type { HeadlessTurnInput, HeadlessTurnResult } from '../chat/turn.ts'
import { runWithUsageScope } from '../../usage.ts'
import { logger } from '../../log.ts'
import { admitAgentTools, admittedToolIdentifiers } from './admission.ts'
import type { AdmissionContext } from './admission.ts'

export interface ClaimedRun {
  runId: string
  agentId: string
  agentName: string
  ownerEmail: string
  trigger: 'schedule' | 'manual'
  slotAt: string
  approvalHash: string
  /** the approved snapshot (never the live row) */
  definition: AgentDefinition
  instanceId: string
}

export interface RunOutcome {
  status: 'succeeded' | 'failed' | 'cancelled' | 'skipped'
  errorCode: string | null
  sessionId: string | null
  messageId: string | null
  costUsd: number | null
  unpriced: boolean
  toolNames: string[]
  /** the GrantCode of a failed mint (a code, never a message); recorded in the audit row */
  grantCode?: string | null
}

/** disable the schedule at once (§1.8) */
export const PERMANENT_RUN_ERRORS: ReadonlySet<string> = new Set([
  'approval_expired',
  'approval_changed',
  'grant_required',
  'tool_not_admitted',
  'model_not_allowed',
  'sp_model_denied',
  'sp_no_user_credentials',
  'owner_permission_denied',
])
/** count toward the consecutive-failure threshold */
export const TRANSIENT_RUN_ERRORS: ReadonlySet<string> = new Set(['sp_unavailable', 'grant_unavailable', 'gateway_error', 'timeout', 'lease_lost', 'lease_expired', 'db_error'])
/** neither disable nor count */
export const NEUTRAL_RUN_ERRORS: ReadonlySet<string> = new Set(['cost_cap', 'shutdown', 'grant_held'])
const KNOWN_CODES: ReadonlySet<string> = new Set([...PERMANENT_RUN_ERRORS, ...TRANSIENT_RUN_ERRORS, ...NEUTRAL_RUN_ERRORS])

/** a model with no price is capped by tokens instead (§1.9) */
export const UNPRICED_TOKEN_CAP = 200_000
const DEFAULT_HEARTBEAT_MS = 30_000
const LEASE_MISSES_TO_ABORT = 2

export interface AgentReadiness {
  status: string
  approvalExpiresAt: string | null
  definition: AgentDefinition
}

/** Everything the run reads or writes outside the turn, injectable for tests. */
export interface RunDeps {
  /** the owner's offline-grant token (`OfflineGrant.mint`); the ONLY way to a data-plane credential, there is no app-SP fallback */
  mintOwner: (ownerEmail: string) => Promise<GrantMint>
  /** the owner's live agent row, read through the owner's RLS identity */
  readAgent: (ownerEmail: string, token: string, agentId: string) => Promise<AgentReadiness | null>
  admissionContext: (ownerEmail: string, token: string) => Promise<AdmissionContext>
  /** the model the run uses: the approved one while the catalog offers it, else the app default (an admin removed it); null = the catalog offers none */
  resolveModel: (ownerEmail: string, token: string, model: string) => Promise<string | null>
  createSession: (ownerEmail: string, token: string, o: { title: string; model: string; systemPrompt: string }) => Promise<string>
  addUserMessage: (ownerEmail: string, token: string, o: { sessionId: string; content: string }) => Promise<void>
  runTurn: (input: HeadlessTurnInput) => Promise<HeadlessTurnResult>
  /** the lease heartbeat (W4-4c wires it to renewLease); absent = the caller renews the lease itself */
  renewLease?: (run: ClaimedRun) => Promise<boolean>
  heartbeatMs: number
  now: () => number
}

const defaultDeps: RunDeps = {
  mintOwner: (ownerEmail) => sharedOfflineGrant().mint(ownerEmail),
  readAgent: async (ownerEmail, token, agentId) => {
    const a = await getAgent(ownerEmail, token, agentId)
    return a ? { status: a.status, approvalExpiresAt: a.approvalExpiresAt, definition: a.definition } : null
  },
  admissionContext: async (ownerEmail, token) => {
    // FAIL CLOSED: the two reads are NOT best-effort here (a user chat degrades to "all enabled" and a cached catalog;
    // an unattended run must not). A read error propagates to codeOf() (db_error) and the run ends before the model.
    const [toolPolicy, rows] = await Promise.all([getToolPolicy(ownerEmail, token), listMcpCatalogRows(ownerEmail, token)])
    const entries = buildMcpCatalog(rows)
    return { toolPolicy, catalog: new Map(entries.map((e) => [e.connectionName, { credentialClass: e.credentialClass ?? null }])) }
  },
  resolveModel: async (ownerEmail, token, model) => {
    const list = await getUserModels({ email: ownerEmail, token })
    return list.length ? pickModelId(list, model, '') : null
  },
  createSession: async (ownerEmail, token, o) => String(await createSession(ownerEmail, token, o.title, o.model, o.systemPrompt, [])),
  addUserMessage: async (ownerEmail, token, o) => {
    await addMessage(ownerEmail, token, { sessionId: o.sessionId, role: 'user', content: o.content, attachments: null })
  },
  runTurn: runTurnHeadless,
  heartbeatMs: DEFAULT_HEARTBEAT_MS,
  now: () => Date.now(),
}

/** Only exact members of the run's admitted identifiers (admittedToolIdentifiers) enter an outcome; the rest is dropped. */
export function approvedToolNames(names: readonly unknown[], admitted: ReadonlySet<string>): string[] {
  return [...new Set(names.filter((n): n is string => typeof n === 'string' && admitted.has(n)))]
}

class RunError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

/** A failure's stable code. Anything not in the §1.8 vocabulary (a tool's or a driver's own text) becomes a generic one. */
function codeOf(e: unknown): string {
  const code = typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : ''
  if (KNOWN_CODES.has(code)) return code
  if (/^[0-9A-Z]{5}$/.test(code)) return 'db_error' // a Postgres SQLSTATE
  // a connection-level failure (refused, timed out, reset, a closed pool) is the database, not the gateway
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EHOSTUNREACH)$/.test(code)) return 'db_error'
  if (/\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection terminated|Connection terminated|pool (is )?(closed|ended)|timeout exceeded when trying to connect)\b/i.test(String((e as { message?: unknown })?.message ?? ''))) return 'db_error'
  if (/PERMISSION_DENIED/i.test(String((e as { message?: unknown })?.message ?? ''))) return 'owner_permission_denied'
  return 'gateway_error'
}

/** `<agent name> · YYYY-MM-DD HH:mm (<tz>)`, the time of the slot in the agent's schedule zone (UTC for none). */
export function runSessionTitle(name: string, slotAt: string, tz: string | undefined): string {
  const zone = tz || 'UTC'
  let parts: Record<string, string>
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        .formatToParts(new Date(slotAt))
        .map((p) => [p.type, p.value])
    )
  } catch {
    return runSessionTitle(name, slotAt, 'UTC')
  }
  return `${name} · ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${zone})`
}

type AbortReason = 'timeout' | 'cost_cap' | 'shutdown' | 'lease_lost'
const reasonOf = (signal: AbortSignal): AbortReason => {
  const r = signal.reason
  const text = typeof r === 'string' ? r : r instanceof Error ? r.message : ''
  return text === 'lease_lost' ? 'lease_lost' : 'shutdown' // an external abort with no reason is the shutdown
}

type RunToken = { ok: true; token: string } | { ok: false; errorCode: string; grantCode: string | null }

/** What each mint failure does to a run: the grant's own disposition (grantDispatch.ts), as one stable code. Never a message. */
function grantFailure(m: Extract<GrantMint, { ok: false }>): RunToken {
  const how = m.code in grantDisposition ? grantDisposition[m.code] : 'pause' // an unknown code is the user's to fix, never a silent retry
  return { ok: false, errorCode: how === 'pause' ? 'grant_required' : how === 'skip' ? 'grant_held' : 'grant_unavailable', grantCode: String(m.code) }
}

async function mintForRun(ownerEmail: string, deps: RunDeps, timeoutMs: number): Promise<RunToken> {
  const mint = async (): Promise<GrantMint | null> => {
    try {
      return await deps.mintOwner(ownerEmail)
    } catch {
      return null // never the message: a mint's failure can carry what the token endpoint said
    }
  }
  const outlives = (m: { expiresAt: number }) => m.expiresAt - deps.now() >= Math.max(TURN_MARGIN_MS, timeoutMs)
  let m = await mint()
  if (m && m.ok && !outlives(m)) m = await mint() // re-minted ONCE, as fireRuns does
  if (!m) return { ok: false, errorCode: 'grant_unavailable', grantCode: 'mint_threw' }
  if (!m.ok) return grantFailure(m)
  if (!outlives(m)) return { ok: false, errorCode: 'grant_unavailable', grantCode: 'token_short_lived' }
  return { ok: true, token: m.token }
}

export async function executeAgentRun(
  run: ClaimedRun,
  o: { signal: AbortSignal; maxRunCostUsd: number; timeoutMs: number; deps?: Partial<RunDeps> }
): Promise<RunOutcome> {
  const deps: RunDeps = { ...defaultDeps, ...o.deps }
  return withRunIdentity({ runAs: 'user' }, async () => {
    const out: RunOutcome = { status: 'failed', errorCode: null, sessionId: null, messageId: null, costUsd: null, unpriced: false, toolNames: [] }
    const fail = (code: string): RunOutcome => ({ ...out, status: 'failed', errorCode: code })

    // ---- what can stop the run: the caller's signal (shutdown, lease lost), the timeout, the cost cap ----
    const stop = new AbortController()
    let why: AbortReason | null = null
    const abort = (reason: AbortReason) => {
      if (why) return
      why = reason
      stop.abort(reason)
    }
    const onOuter = () => abort(reasonOf(o.signal))
    if (o.signal.aborted) onOuter()
    else o.signal.addEventListener('abort', onOuter, { once: true })
    const timer = setTimeout(() => abort('timeout'), o.timeoutMs)
    let spent = 0
    let unpricedTokens = 0
    let sawUnpriced = false
    let priced = 0
    let misses = 0
    let beat: ReturnType<typeof setInterval> | null = null
    try {
      if (currentRunAs() !== 'user') throw new RunError('grant_unavailable') // unreachable: asserted for the identity contract
      // ---- the owner's token, from the offline grant: minted again ONCE when it would not outlive the run (fireRuns.ts); no SP fallback ----
      const minted = await mintForRun(run.ownerEmail, deps, o.timeoutMs)
      // a held integration is not a failure of the run: it is skipped (neutral for the counters, nothing is paused)
      if (!minted.ok) return { ...fail(minted.errorCode), status: minted.errorCode === 'grant_held' ? 'skipped' : 'failed', grantCode: minted.grantCode }
      const token = minted.token
      if (why) return finish(out, why)

      // ---- readiness, as the owner: still the approved definition, still unexpired ----
      let live: AgentReadiness | null
      try {
        live = await deps.readAgent(run.ownerEmail, token, run.agentId)
      } catch {
        return fail('db_error')
      }
      if (!live || live.status !== 'approved') return fail('approval_changed')
      if (!live.approvalExpiresAt || new Date(live.approvalExpiresAt).getTime() <= deps.now()) return fail('approval_expired')
      // what runs is the snapshot the admin approved: it must still be that hash, and the row must not have moved on
      if (approvalHash(run.definition) !== run.approvalHash || approvalHash(live.definition) !== run.approvalHash) return fail('approval_changed')

      // ---- admission: today's org policy and catalog, against the approved tools and model ----
      const def = run.definition
      const ctx = await deps.admissionContext(run.ownerEmail, token)
      // the approved snapshot keeps its model; when an admin removed it, this run (like a chat) uses the app default instead of failing
      const model = await deps.resolveModel(run.ownerEmail, token, def.model)
      if (!model) return fail('model_not_allowed')
      const admitted = admitAgentTools(def, ctx)
      if (!admitted.ok) return fail('tool_not_admitted')

      // ---- the owner's new chat, with the agent's prompt as the user message ----
      const sessionId = await deps.createSession(run.ownerEmail, token, {
        title: runSessionTitle(run.agentName, run.slotAt, def.schedule?.tz),
        model,
        systemPrompt: def.instructions,
      })
      out.sessionId = sessionId
      await deps.addUserMessage(run.ownerEmail, token, { sessionId, content: def.prompt })
      if (why) return finish(out, why)

      // ---- the lease heartbeat: two misses in a row and the run stops as lease_lost ----
      if (deps.renewLease) {
        beat = setInterval(() => {
          deps.renewLease!(run).then(
            (ok) => {
              misses = ok ? 0 : misses + 1
              if (misses >= LEASE_MISSES_TO_ABORT) abort('lease_lost')
            },
            () => {
              if (++misses >= LEASE_MISSES_TO_ABORT) abort('lease_lost')
            }
          )
        }, deps.heartbeatMs)
      }

      // ---- the turn, inside the run's usage scope: rows are the owner's, kind 'scheduled' ----
      const result = await runWithUsageScope(
        {
          email: run.ownerEmail,
          token: token,
          kind: 'scheduled',
          sessionId,
          tags: { agent_id: run.agentId, agent_run_id: run.runId },
          onCost: (costUsd, tokens) => {
            if (costUsd == null) {
              sawUnpriced = true
              unpricedTokens += tokens
              if (unpricedTokens > UNPRICED_TOKEN_CAP) abort('cost_cap')
            } else {
              priced++
              spent += costUsd
              if (spent >= o.maxRunCostUsd) abort('cost_cap')
            }
          },
        },
        () =>
          deps.runTurn({
            email: run.ownerEmail,
            token: token,
            requestId: `agent-run-${run.runId}`,
            sessionId,
            userText: def.prompt,
            opts: { model, systemPrompt: def.instructions, reasoningEffort: def.reasoningEffort, toolRefs: admitted.turnToolRefs, lang: def.lang },
            signal: stop.signal,
          })
      )
      out.messageId = result.messageId
      out.toolNames = approvedToolNames(result.toolNames, admittedToolIdentifiers(def))
      out.costUsd = priced > 0 ? spent : null
      out.unpriced = sawUnpriced
      if (result.status === 'ok') return { ...out, status: 'succeeded', errorCode: null }
      if (result.status === 'aborted' || why) return finish(out, why ?? 'shutdown')
      return fail(codeOf({ code: result.errorCode }))
    } catch (e) {
      if (why) return finish(out, why)
      const code = codeOf(e)
      logger.warn('agent run failed', { agent_id: run.agentId, run_id: run.runId, code })
      return { ...out, status: 'failed', errorCode: code }
    } finally {
      clearTimeout(timer)
      if (beat) clearInterval(beat)
      o.signal.removeEventListener('abort', onOuter)
    }
  })
}

/** The outcome of a run that was stopped from outside the turn. */
function finish(out: RunOutcome, why: AbortReason): RunOutcome {
  if (why === 'shutdown') return { ...out, status: 'cancelled', errorCode: 'shutdown' }
  return { ...out, status: 'failed', errorCode: why }
}
