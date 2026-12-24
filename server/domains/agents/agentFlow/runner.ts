// runGraph: runs a validated Studio agent graph (item 11, design-agents §2 and §6.1).
//
// A run always uses the INVOKER's identity (`ctx.token`): sharing an agent never shares data access. Everything that
// reaches a model or a tool goes through `deps`, so this module is pure orchestration: order, branches, the §2 caps,
// approval, cancel. Nothing here persists; the route (T4) writes the run row from the result and the events.
//
// Caps (RUN_LIMIT_DEFAULTS / RUN_LIMIT_CAPS in shared/agentGraph.ts): steps, a per-node and a per-run time budget, the
// number of nodes in flight and the size of any output. TIME (design-agents §6.10): every limit reads ONE run clock
// (./runClock.ts). nodeTimeoutMs and runTimeoutMs meter ACTIVE time; waiting for a human has its own budget (maxWaitMs, the
// union of all waits) and count (maxApprovals); the caller's wallBudgetMs is never paused. `deps.now`, `deps.setTimer` and
// `deps.clearTimer` are injected together so a test drives time and timers with one virtual clock.
import { clampRunLimits, outwardSends, validateGraph } from '../../../../shared/agentGraph.ts'
import { createRunClock } from './runClock.ts'
import type { Expiry, RunTiming } from './runClock.ts'
import type { Graph, GraphEdge, GraphError, GraphNode, RunLimits, RunTrigger } from '../../../../shared/agentGraph.ts'
import { classifyNodeError } from './nodeError.ts'

export interface Usage {
  prompt_tokens: number
  completion_tokens: number
}
export interface RunCtx {
  email: string
  token: string
  lang: 'pt' | 'en' | 'es'
}
/** What can leave, as the approver sees it. `payload` is the exact data: the rendered prompt at an approval node, the exact tool arguments at a call. */
export type ApprovalSend = ReturnType<typeof outwardSends>[number] & { payload: unknown }
export interface ApprovalRequest {
  stepId: string
  message?: string
  sends: ApprovalSend[]
  /** aborted when the run is cancelled or times out: a resolver should stop waiting */
  signal?: AbortSignal
}
/**
 * Everything a run reaches goes through here.
 * CONTRACT: `llm` and `agent` are server code and must not do work while they await `approveCall` (the clock counts that
 * time as waiting, and a wait buys no work). Production passes `now: () => performance.now()` (monotonic).
 */
export interface RunDeps {
  now: () => number
  /** default: the global setTimeout / clearTimeout. A test that fakes `now` fakes these with it (./fakeTime.ts) */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (h: unknown) => void
  llm: (cfg: { prompt: string; system?: string; model?: string; temperature?: number }, o: { signal: AbortSignal; ctx: RunCtx }) => Promise<{ text: string; usage: Usage }>
  agent: (
    cfg: { instructions: string; prompt: string; model?: string; temperature?: number; tools: { kind: string }[] },
    o: { signal: AbortSignal; ctx: RunCtx; sendsApproved: boolean; nodeId: string; approveCall: (send: ApprovalSend) => Promise<boolean> }
  ) => Promise<{ text: string; usage: Usage }>
  requestApproval: (req: ApprovalRequest) => Promise<'approve' | 'reject'>
}
export type RunEvent =
  | { type: 'step.start'; nodeId: string }
  | { type: 'step.end'; nodeId: string; ms: number; activeMs: number; waitMs: number; status: StepStatus; errorCode?: string }
  | { type: 'awaiting_approval'; stepId: string; sends: ApprovalSend[]; waitLeftMs: number }
export type StepStatus = 'ok' | 'skipped' | 'error' | 'rejected'
export interface RunStep {
  nodeId: string
  type: string
  status: StepStatus
  /** wall time of the step; always activeMs + waitMs */
  ms: number
  activeMs: number
  waitMs: number
  errorCode?: string
}
export type RunStatus = 'succeeded' | 'failed' | 'cancelled' | 'rejected'
export interface RunResult {
  status: RunStatus
  output: string
  truncated: boolean
  steps: RunStep[]
  usage: Usage
  artifacts: { kind: string; title: string; body: string }[]
  limits: RunLimits
  /** wallMs === activeMs + waitMs, exactly; `waitMs` counts overlapping waits once */
  timing: RunTiming & { approvals: number }
  errorCode?: string
  errorMessage?: string
  errors?: GraphError[]
}
export interface RunOpts {
  trigger: RunTrigger
  input: string
  ctx: RunCtx
  deps: RunDeps
  limits?: Partial<Record<keyof RunLimits, unknown>>
  /** the caller's remaining wall time, waits included (never paused); none if absent. The chat turn passes what is left of its ceiling */
  wallBudgetMs?: number
  signal?: AbortSignal
  onEvent?: (e: RunEvent) => void
}

class NodeError extends Error {
  code: string
  constructor(code: string, message = code) {
    super(message)
    this.code = code
  }
}

const REF = /\{\{\s*(?:(input)|([A-Za-z0-9_-]+)\.output)\s*\}\}/g
const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s)

export async function runGraph(graph: unknown, opts: RunOpts): Promise<RunResult> {
  const limits = clampRunLimits(opts.limits)
  const result: RunResult = { status: 'succeeded', output: '', truncated: false, steps: [], usage: { prompt_tokens: 0, completion_tokens: 0 }, artifacts: [], limits, timing: { wallMs: 0, activeMs: 0, waitMs: 0, approvals: 0 } }
  const fail = (code: string, message?: string): RunResult => ({ ...result, status: 'failed', errorCode: code, ...(message ? { errorMessage: message.slice(0, 300) } : {}) })

  const verdict = validateGraph(graph, { trigger: opts.trigger })
  if (!verdict.ok) return { ...fail('invalid_graph'), errors: verdict.errors }
  const { nodes, edges } = graph as Graph
  const { deps, ctx } = opts
  const byId = new Map<string, GraphNode>(nodes.map((n) => [n.id, n]))
  const incoming = new Map<string, GraphEdge[]>(nodes.map((n) => [n.id, []]))
  for (const e of edges) incoming.get(e.target)!.push(e)

  const outputs = new Map<string, string>()
  const state = new Map<string, 'ok' | 'skipped'>() // finished nodes
  const live = new Map<string, string | undefined>() // ok node -> the branch it took (an `if`: 'true' | 'false')
  const approved = new Set<string>() // nodes with an approved approval node upstream (or themselves)
  const started = new Set<string>()
  const replies: string[] = []
  let artifactChars = 0

  const render = (tpl: string) =>
    tpl.replace(REF, (_m, isInput: string | undefined, id: string | undefined) => (isInput ? opts.input : outputs.get(id!) ?? ''))

  const runAbort = new AbortController()
  const cancelled = () => !!opts.signal?.aborted
  const onExternalAbort = () => halt('cancelled')
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true })

  let stop: { status: RunStatus; code?: string; message?: string } | null = null
  const halt = (status: RunStatus, code?: string, message?: string) => {
    if (!stop) stop = { status, code, message }
    runAbort.abort()
  }
  // cancelled beats every expiry; the first stop wins
  const expire = (e: Expiry) => {
    if (stop) return
    if (cancelled()) return halt('cancelled')
    halt('failed', e.code)
  }
  let approvals = 0
  const wallMs = typeof opts.wallBudgetMs === 'number' && Number.isFinite(opts.wallBudgetMs) ? Math.max(0, opts.wallBudgetMs) : Infinity
  const clock = createRunClock(
    { now: deps.now, setTimer: deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)), clearTimer: deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)) },
    { nodeMs: limits.nodeTimeoutMs, runActiveMs: limits.runTimeoutMs, waitMs: limits.maxWaitMs, wallMs },
    expire
  )
  let usedSteps = 0
  const inflight = new Map<string, Promise<void>>()

  // the live incoming edges of a node whose upstream has all finished
  const liveEdges = (id: string) =>
    incoming.get(id)!.filter((e) => state.get(e.source) === 'ok' && (byId.get(e.source)!.type !== 'if' || live.get(e.source) === e.sourceHandle))

  // like render, but a reference to a node that has not run yet stays visible instead of vanishing
  const renderKnown = (tpl: string) =>
    tpl.replace(REF, (m, isInput: string | undefined, id: string | undefined) => (isInput ? opts.input : outputs.has(id!) ? outputs.get(id!)! : m))

  let callSeq = 0
  // The ONE path of every approval, approval nodes and per-call approvals alike. The wait is metered by the run clock (it
  // pauses the node's and the run's active budgets and spends maxWaitMs); a halt, a cancel or an expiry aborts `signal`, which
  // ends the wait at that reading. Over maxApprovals nothing is shown or sent.
  async function askApproval(nodeId: string, stepId: string, message: string | undefined, sends: ApprovalSend[], signal: AbortSignal): Promise<'approve' | 'reject'> {
    if (signal.aborted) throw new NodeError('aborted')
    if (approvals >= limits.maxApprovals) {
      halt('failed', 'approval_cap')
      throw new NodeError('approval_cap')
    }
    approvals++
    const h = clock.beginWait(nodeId)
    let onAbort: (() => void) | undefined
    let decision: 'approve' | 'reject'
    try {
      opts.onEvent?.({ type: 'awaiting_approval', stepId, sends, waitLeftMs: clock.waitLeftMs() })
      const aborted = new Promise<never>((_res, rej) => {
        onAbort = () => rej(new NodeError('aborted'))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      const asked = (async () => deps.requestApproval({ stepId, ...(message ? { message } : {}), sends, signal }))()
      decision = await Promise.race([asked, aborted])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      clock.endWait(h)
    }
    // An answer is only honoured if, at the reading taken as the wait ended, nothing is exhausted. The alarm may be late (or
    // never fire); the reading decides. Everything that can act on an approval (the guarded tool call, the approval node's
    // `approved` flag) sits behind this return, so an expired approval is discarded before any effect.
    if (cancelled()) {
      halt('cancelled')
      throw new NodeError('aborted')
    }
    if (stop) throw new NodeError('halted')
    const due = clock.check()
    if (due) {
      expire(due)
      throw new NodeError('halted')
    }
    return decision
  }

  async function execute(node: GraphNode, signal: AbortSignal): Promise<{ text: string; usage?: Usage }> {
    const c = node.config as Record<string, any>
    const lives = liveEdges(node.id)
    switch (node.type) {
      case 'trigger_manual':
      case 'trigger_chat':
        return { text: opts.input }
      case 'llm': {
        const r = await deps.llm({ prompt: render(c.prompt), ...(c.system ? { system: render(c.system) } : {}), ...(c.model ? { model: c.model } : {}), ...(c.temperature !== undefined ? { temperature: c.temperature } : {}) }, { signal, ctx })
        return { text: r.text, usage: r.usage }
      }
      case 'agent': {
        const r = await deps.agent(
          { instructions: render(c.instructions ?? ''), prompt: render(c.prompt), ...(c.model ? { model: c.model } : {}), ...(c.temperature !== undefined ? { temperature: c.temperature } : {}), tools: c.tools ?? [] },
          { signal, ctx, sendsApproved: approved.has(node.id), nodeId: node.id, approveCall: async (send) => (await askApproval(node.id, `${node.id}:call:${++callSeq}`, undefined, [send], signal)) === 'approve' }
        )
        return { text: r.text, usage: r.usage }
      }
      case 'if': {
        const left = render(c.left)
        const right = render(c.right ?? '')
        const yes =
          c.op === 'contains' ? left.includes(right) : c.op === 'not_contains' ? !left.includes(right) : c.op === 'equals' ? left === right : c.op === 'not_equals' ? left !== right : c.op === 'empty' ? left.trim() === '' : left.trim() !== ''
        live.set(node.id, yes ? 'true' : 'false')
        return { text: left }
      }
      case 'merge': {
        const parts = lives.map((e) => outputs.get(e.source) ?? '')
        return { text: c.mode === 'first' ? (parts[0] ?? '') : parts.join('\n\n') }
      }
      case 'approval': {
        // the payload of an agent node's send is its rendered prompt as known now; the exact tool arguments are
        // approved again, call by call, when the model produces them (askApproval via approveCall)
        const sends = outwardSends({ nodes })
          .filter((s) => reaches(node.id, s.nodeId))
          .map((s) => ({ ...s, payload: { prompt: renderKnown(String((byId.get(s.nodeId)!.config as Record<string, unknown>).prompt ?? '')) } }))
        const decision = await askApproval(node.id, node.id, c.message, sends, signal)
        if (decision !== 'approve') throw new NodeError('rejected')
        approved.add(node.id)
        return { text: opts.input }
      }
      case 'output_reply': {
        const text = render(c.template)
        replies.push(text)
        return { text }
      }
      case 'output_artifact': {
        // artifact bodies spend the same output budget as the reply
        const room = Math.max(0, limits.maxOutputChars - artifactChars)
        const full = render(c.template)
        const body = cap(full, room)
        if (body.length < full.length) result.truncated = true
        artifactChars += body.length
        result.artifacts.push({ kind: c.kind, title: render(c.title), body })
        return { text: body }
      }
    }
  }

  // downstream reachability, for the sends an approval node lists
  const children = new Map<string, string[]>(nodes.map((n) => [n.id, []]))
  for (const e of edges) children.get(e.source)!.push(e.target)
  function reaches(from: string, to: string): boolean {
    const seen = new Set([from])
    const stack = [from]
    while (stack.length) for (const m of children.get(stack.pop()!)!) if (!seen.has(m)) (seen.add(m), stack.push(m))
    return seen.has(to) && from !== to
  }

  // a dep that ignores its signal must not hang the run: the node ends when its signal is aborted
  function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new NodeError('aborted'))
      if (signal.aborted) {
        p.catch(() => {})
        return onAbort()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      p.then(
        (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
        (e) => (signal.removeEventListener('abort', onAbort), reject(e))
      )
    })
  }

  async function runNode(node: GraphNode): Promise<void> {
    opts.onEvent?.({ type: 'step.start', nodeId: node.id })
    clock.startActive(node.id)
    const nodeAbort = new AbortController()
    const forward = () => nodeAbort.abort()
    runAbort.signal.addEventListener('abort', forward, { once: true })
    if (runAbort.signal.aborted) forward()
    let status: StepStatus = 'ok'
    let errorCode: string | undefined
    try {
      const r = await raceAbort(execute(node, nodeAbort.signal), nodeAbort.signal)
      // a reading past a budget fails the node even if no timer fired, and its output is discarded
      const t = clock.stopActive(node.id)
      if (!stop) {
        const e: Expiry | null = clock.check() ?? (t.activeMs > limits.nodeTimeoutMs ? { code: 'node_timeout', nodeId: node.id } : null)
        if (e) expire(e)
      }
      if (stop) throw new NodeError('halted')
      if (r.usage) {
        result.usage.prompt_tokens += r.usage.prompt_tokens || 0
        result.usage.completion_tokens += r.usage.completion_tokens || 0
      }
      const text = cap(r.text, limits.maxOutputChars)
      if (text.length < r.text.length) result.truncated = true
      outputs.set(node.id, text)
      state.set(node.id, 'ok')
    } catch (e) {
      status = 'error'
      const halted = stop as { status: RunStatus; code?: string } | null
      if (cancelled()) {
        errorCode = 'cancelled'
        halt('cancelled')
      } else if (e instanceof NodeError && e.code === 'rejected') {
        status = 'rejected'
        halt('rejected')
      } else if (halted) {
        // the code of the stop (an expiry or a cap), recorded once, never recomputed
        errorCode = halted.code ?? 'halted'
      } else {
        errorCode = classifyNodeError(e)
        halt('failed', errorCode, e instanceof Error ? e.message : String(e))
      }
      state.set(node.id, 'skipped')
    } finally {
      runAbort.signal.removeEventListener('abort', forward)
    }
    const t = clock.stopActive(node.id)
    result.steps.push({ nodeId: node.id, type: node.type, status, ms: t.wallMs, activeMs: t.activeMs, waitMs: t.waitMs, ...(errorCode ? { errorCode } : {}) })
    opts.onEvent?.({ type: 'step.end', nodeId: node.id, ms: t.wallMs, activeMs: t.activeMs, waitMs: t.waitMs, status, ...(errorCode ? { errorCode } : {}) })
  }

  const skip = (node: GraphNode) => {
    state.set(node.id, 'skipped')
    result.steps.push({ nodeId: node.id, type: node.type, status: 'skipped', ms: 0, activeMs: 0, waitMs: 0 })
    opts.onEvent?.({ type: 'step.end', nodeId: node.id, ms: 0, activeMs: 0, waitMs: 0, status: 'skipped' })
  }

  try {
    for (;;) {
      if (cancelled()) halt('cancelled')
      // settle what is ready: skipped nodes resolve at once, runnable ones start while there is room
      let progressed = true
      while (progressed && !stop) {
        progressed = false
        for (const node of nodes) {
          if (started.has(node.id)) continue
          const ins = incoming.get(node.id)!
          if (ins.some((e) => !state.has(e.source))) continue
          const lives = liveEdges(node.id)
          if (ins.length > 0 && lives.length === 0) {
            started.add(node.id)
            skip(node)
            progressed = true
            continue
          }
          if (inflight.size >= limits.concurrency) continue
          const due = clock.check()
          if (due) {
            expire(due)
            break
          }
          if (usedSteps >= limits.maxSteps) {
            halt('failed', 'step_cap')
            break
          }
          started.add(node.id)
          usedSteps++
          if (lives.some((e) => approved.has(e.source))) approved.add(node.id)
          const p = runNode(node).finally(() => inflight.delete(node.id))
          inflight.set(node.id, p)
          progressed = true
        }
      }
      if (inflight.size === 0) break
      await Promise.race(inflight.values())
    }
  } finally {
    await Promise.allSettled(inflight.values())
  }
  return finish()

  function finish(): RunResult {
    opts.signal?.removeEventListener('abort', onExternalAbort)
    runAbort.abort()
    const tm = clock.run()
    clock.dispose()
    const timing = { ...tm, approvals }
    const s = stop as { status: RunStatus; code?: string; message?: string } | null
    const joined = replies.join('\n\n')
    const output = cap(joined, Math.max(0, limits.maxOutputChars - artifactChars))
    if (s) return { ...result, timing, status: s.status, ...(s.code ? { errorCode: s.code } : {}), ...(s.message ? { errorMessage: s.message.slice(0, 300) } : {}), output }
    if (output.length < joined.length) result.truncated = true
    return { ...result, timing, output }
  }
}
