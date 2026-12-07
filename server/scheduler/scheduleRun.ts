// One unattended run of a user's schedule (v2-scope runner-t4, design §4.4 "Scheduled run", D48, D49, D60.4).
//
// D61: A SCHEDULE RUN NEVER USES THE APP'S SERVICE PRINCIPAL, for anything: not the model, not the data, not web search. What a schedule does (LLM spend, data
// access) is tied to its user, so the run takes the OWNER's own token (`userToken`, the catch-up's OBO token) and nothing else: there is no SP-token dependency in
// this file (a test scans for it), the identity is `user` on the `schedule` route, and the usage rows are the owner's.
// What it does, in order, under withRunIdentity({ runAs: 'user', route: 'schedule' }):
//   1. read the live schedule AND its contents as the OWNER (the scheduler's own identity reads no contents, D48), and refuse to go on unless it is still `active`;
//   2. admission: the run's tools are snapshot ∩ the tools the owner has enabled now ∩ the admin's policy (scheduleAdmission.ts), a dropped one is noted;
//   3. a NEW chat of the owner titled `<name> · YYYY-MM-DD HH:mm (tz)`, with the prompt as the user message;
//   4. the headless turn, with its events PERSISTED THROUGH THE TURN RUNNER (a turn_runs row of route 'schedule', so the chat can be watched live and replayed),
//      spend on the owner's meter as kind 'scheduled' (the owner's token, the owner's email);
//   5. an outcome of codes and ids: status, error code, session, message, cost, the admitted tool identifiers, the turn run. Never the name or the prompt.
// This function never writes schedule_runs: the scheduler (index.ts) owns the claim, the lease and the bookkeeping, like executeAgentRun.
import type { AgentSchedule } from '../agents/definition.ts'
import { createSession, addMessage, getToolPolicy, listMcpCatalogRows, listUserMcpConnections } from '../db.ts'
import { buildMcpCatalog } from '../externalMcp.ts'
import { getUserModels, pickModelId } from '../models.ts'
import { withRunIdentity } from '../runIdentity.ts'
import { runTurnHeadless } from '../turn.ts'
import type { HeadlessTurnInput, HeadlessTurnResult } from '../turn.ts'
import { turnRunner, TurnRunError } from '../turnRunner.ts'
import type { TurnRunner } from '../turnRunner.ts'
import { runWithUsageScope } from '../usage.ts'
import { readScheduleForRun } from '../db/schedules.ts'
import { logger } from '../log.ts'
import { codeOf, finish, reasonOf, runSessionTitle, DEFAULT_HEARTBEAT_MS, LEASE_MISSES_TO_ABORT, PERMANENT_RUN_ERRORS, UNPRICED_TOKEN_CAP } from './run.ts'
import type { AbortReason, RunOutcome } from './run.ts'
import { admitScheduleTools } from './scheduleAdmission.ts'
import type { ScheduleAdmissionContext } from './scheduleAdmission.ts'
import { admittedToolIdentifiers } from './admission.ts'
import { approvedToolNames } from './run.ts'

export interface ClaimedScheduleRun {
  runId: string
  scheduleId: string
  ownerEmail: string
  trigger: 'schedule' | 'manual'
  slotAt: string
  cadence: AgentSchedule
  tools: string[]
  model: string | null
  needsUserIdentity: boolean
  instanceId: string
  /** set only when the claim ran it on a stored grant (T9); absent = the app */
  runAs?: 'user_offline'
}

export interface ScheduleRunOutcome extends RunOutcome {
  /** the turn_runs row that holds the run's events (null before the turn started) */
  turnRunId: string | null
  /** the tools of the snapshot that fell out of this run's set (never names or text) */
  dropped: string[]
}

/** The schedule as the owner sees it at the start of a run. */
export interface LiveSchedule {
  status: string
  needsUserIdentity: boolean
  cadence: AgentSchedule
  tools: string[]
  model: string | null
  name: string
  prompt: string
  language: 'pt' | 'en' | 'es' | null
}

/** disable the schedule at once. The agent vocabulary minus the approval codes (a schedule has no approval), plus the schedule-only ones. */
export const SCHEDULE_PERMANENT_ERRORS: ReadonlySet<string> = new Set([
  ...[...PERMANENT_RUN_ERRORS].filter((c) => !c.startsWith('approval_')),
  'tool_not_allowed_in_schedules',
  'schedules_disabled',
  'sp_no_company_data',
])

export interface ScheduleRunDeps {
  /** the live schedule + its contents, through the owner's RLS identity */
  readSchedule: (ownerEmail: string, userToken: string, scheduleId: string) => Promise<LiveSchedule | null>
  admissionContext: (ownerEmail: string, userToken: string) => Promise<Pick<ScheduleAdmissionContext, 'toolPolicy' | 'catalog'>>
  /** the refs the owner has enabled now (null = no per-user restriction) */
  ownerEnabledTools: (ownerEmail: string, userToken: string) => Promise<ReadonlySet<string> | null>
  resolveModel: (ownerEmail: string, userToken: string, model: string | null) => Promise<string | null>
  createSession: (ownerEmail: string, userToken: string, o: { title: string; model: string; systemPrompt: string }) => Promise<string>
  addUserMessage: (ownerEmail: string, userToken: string, o: { sessionId: string; content: string }) => Promise<void>
  runTurn: (input: HeadlessTurnInput) => Promise<HeadlessTurnResult & { turnRunId?: string | null }>
  renewLease?: (run: ClaimedScheduleRun) => Promise<boolean>
  heartbeatMs: number
  now: () => number
}

/** `<schedule name> · YYYY-MM-DD HH:mm (<tz>)`: the same title rule as an agent's run chat. */
export const runScheduleTitle = runSessionTitle

/**
 * The headless turn with its events persisted through the runner: a `schedule`-route turn_runs row (run as the owner), every event numbered and flushed in
 * batches, the run finished with the message id. A busy chat or the owner's cap becomes a coded error, never a thrown message.
 */
export async function persistHeadlessTurn(
  input: HeadlessTurnInput,
  o: { runner?: TurnRunner; turn?: (i: HeadlessTurnInput) => Promise<HeadlessTurnResult> } = {}
): Promise<HeadlessTurnResult & { turnRunId: string | null }> {
  const runner = o.runner ?? turnRunner
  const turn = o.turn ?? runTurnHeadless
  const res = runner.response(NO_SOCKET)
  let run
  try {
    run = await res.begin({ ownerEmail: input.email, token: input.token, sessionId: input.sessionId, route: 'schedule', runAs: 'user' })
  } catch (e) {
    if (e instanceof TurnRunError) return { status: 'error', messageId: null, finishReason: null, stoppedEarly: null, toolNames: [], errorCode: e.code, turnRunId: null }
    throw e
  }
  let result: HeadlessTurnResult
  try {
    result = await turn({
      ...input,
      onEvent: (e) => {
        run.emit(e as never)
        input.onEvent?.(e)
      },
    })
  } catch (e) {
    await run.finish({ status: 'failed', errorCode: 'turn_failed', messageId: null })
    throw e
  }
  const status = result.status === 'ok' ? 'succeeded' : result.status === 'aborted' ? 'cancelled' : 'failed'
  const code = status === 'failed' ? (/^[a-z_]{1,48}$/.test(result.errorCode ?? '') ? result.errorCode : 'turn_failed') : null
  await run.finish({ status, errorCode: code, messageId: result.messageId })
  return { ...result, turnRunId: run.runId }
}

// the "socket" of a run that has no browser: the runner only needs something to end
const NO_SOCKET = {
  headersSent: true,
  statusCode: 200,
  writableEnded: false,
  setHeader() {},
  flushHeaders() {},
  write: () => true,
  end() {},
  on() {},
  status() {
    return NO_SOCKET
  },
  json() {
    return NO_SOCKET
  },
}

const defaultDeps: ScheduleRunDeps = {
  readSchedule: (ownerEmail, userToken, scheduleId) => readScheduleForRun(ownerEmail, userToken, scheduleId),
  admissionContext: async (ownerEmail, userToken) => {
    // FAIL CLOSED, like an agent's: an unreadable policy or catalog is an error (db_error), never "everything allowed"
    const [toolPolicy, rows] = await Promise.all([getToolPolicy(ownerEmail, userToken), listMcpCatalogRows(ownerEmail, userToken)])
    const entries = buildMcpCatalog(rows)
    return { toolPolicy, catalog: new Map(entries.map((e) => [e.connectionName, { credentialClass: e.credentialClass ?? null }])) }
  },
  // the fixed tools are the same for everyone; a managed MCP service is the owner's only while she keeps it adopted
  ownerEnabledTools: async (ownerEmail, userToken) => {
    const adopted = (await listUserMcpConnections(ownerEmail, userToken)) as { connectionName: string }[]
    return new Set(['web_search', 'generate_image', 'genie_one', 'artifact:deck', 'artifact:spreadsheet', 'artifact:document', ...adopted.map((c) => `mcp:${c.connectionName}`)])
  },
  resolveModel: async (ownerEmail, userToken, model) => {
    const list = await getUserModels({ email: ownerEmail, token: userToken })
    return list.length ? pickModelId(list, model ?? '', '') : null
  },
  createSession: async (ownerEmail, userToken, o) => String(await createSession(ownerEmail, userToken, o.title, o.model, o.systemPrompt, [])),
  addUserMessage: async (ownerEmail, userToken, o) => {
    await addMessage(ownerEmail, userToken, { sessionId: o.sessionId, role: 'user', content: o.content, attachments: null })
  },
  runTurn: (input) => persistHeadlessTurn(input),
  heartbeatMs: DEFAULT_HEARTBEAT_MS,
  now: () => Date.now(),
}

export async function executeScheduleRun(
  run: ClaimedScheduleRun,
  o: { /** the OWNER's own token (D61): the only credential the run ever carries */ userToken: string; signal: AbortSignal; maxRunCostUsd: number; timeoutMs: number; deps?: Partial<ScheduleRunDeps> }
): Promise<ScheduleRunOutcome> {
  const deps: ScheduleRunDeps = { ...defaultDeps, ...o.deps }
  return withRunIdentity({ runAs: 'user', route: 'schedule' }, async () => {
    const out: ScheduleRunOutcome = { status: 'failed', errorCode: null, sessionId: null, messageId: null, costUsd: null, unpriced: false, toolNames: [], turnRunId: null, dropped: [] }
    const fail = (code: string): ScheduleRunOutcome => ({ ...out, status: 'failed', errorCode: code })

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
      const userToken = o.userToken // the owner's own token, and the only one this function ever has
      if (!userToken) return fail('no_user_token')
      if (why) return finishRun(out, why)

      // ---- the live schedule, as the owner: still active, and not one that needs her ----
      let live: LiveSchedule | null
      try {
        live = await deps.readSchedule(run.ownerEmail, userToken, run.scheduleId)
      } catch {
        return fail('db_error')
      }
      if (!live || live.status !== 'active') return { ...out, status: 'cancelled', errorCode: 'schedule_inactive' } // paused, disabled or deleted since the claim: nothing to run
      
      // ---- admission: snapshot ∩ owner-enabled ∩ admin policy ----
      let admitted
      try {
        const [ctx, ownerEnabled] = await Promise.all([deps.admissionContext(run.ownerEmail, userToken), deps.ownerEnabledTools(run.ownerEmail, userToken)])
        admitted = admitScheduleTools(live.tools, { ...ctx, ownerEnabled, identity: 'user' })
      } catch (e) {
        return fail(codeOf(e))
      }
      out.dropped = admitted.dropped.map((d) => d.tool)
      if (admitted.dropped.length) logger.info('schedule run: tools dropped', { schedule_id: run.scheduleId, run_id: run.runId, tool_dropped: admitted.dropped.map((d) => d.reason) })
      const model = await deps.resolveModel(run.ownerEmail, userToken, live.model ?? run.model)
      if (!model) return fail('model_not_allowed')

      // ---- the owner's new chat, with the prompt as the user message ----
      const lang = live.language ?? 'pt'
      const sessionId = await deps.createSession(run.ownerEmail, userToken, { title: runScheduleTitle(live.name, run.slotAt, live.cadence?.tz ?? run.cadence?.tz), model, systemPrompt: '' })
      out.sessionId = sessionId
      await deps.addUserMessage(run.ownerEmail, userToken, { sessionId, content: live.prompt })
      if (why) return finishRun(out, why)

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
          token: userToken,
          kind: 'scheduled',
          sessionId,
          tags: { schedule_id: run.scheduleId, schedule_run_id: run.runId },
          onCost: (costUsd: number | null, tokens: number) => {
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
            token: userToken,
            requestId: `schedule-run-${run.runId}`,
            sessionId,
            userText: live!.prompt,
            opts: { model, systemPrompt: '', reasoningEffort: null, toolRefs: admitted.turnToolRefs, lang },
            signal: stop.signal,
          })
      )
      out.messageId = result.messageId
      out.turnRunId = result.turnRunId ?? null
      out.toolNames = approvedToolNames(result.toolNames, admittedToolIdentifiers({ tools: live.tools.filter((t) => !out.dropped.includes(t)) as never }))
      out.costUsd = priced > 0 ? spent : null
      out.unpriced = sawUnpriced
      if (result.status === 'ok') return { ...out, status: 'succeeded', errorCode: null }
      if (result.status === 'aborted' || why) return finishRun(out, why ?? 'shutdown')
      return fail(result.errorCode === 'turn_busy' || result.errorCode === 'turn_limit' ? 'gateway_error' : codeOf({ code: result.errorCode }))
    } catch (e) {
      if (why) return finishRun(out, why)
      const code = codeOf(e)
      logger.warn('schedule run failed', { schedule_id: run.scheduleId, run_id: run.runId, code })
      return { ...out, status: 'failed', errorCode: code }
    } finally {
      clearTimeout(timer)
      if (beat) clearInterval(beat)
      o.signal.removeEventListener('abort', onOuter)
    }
  })
}

function finishRun(out: ScheduleRunOutcome, why: AbortReason): ScheduleRunOutcome {
  return { ...out, ...finish(out, why) }
}
