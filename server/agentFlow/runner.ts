// runGraph: runs a validated Studio agent graph (item 11, design-agents §2 and §6.1).
//
// A run always uses the INVOKER's identity (`ctx.token`): sharing an agent never shares data access. Everything that
// reaches a model or a tool goes through `deps`, so this module is pure orchestration: order, branches, the §2 caps,
// approval, cancel. Nothing here persists; the route (T4) writes the run row from the result and the events.
//
// Caps (RUN_LIMIT_DEFAULTS / RUN_LIMIT_CAPS in shared/agentGraph.ts): steps, a per-node and a per-run time budget, the
// number of nodes in flight and the size of any output. Time is read from `deps.now` so a test drives it with a fake
// clock; the only real timer is the abort of a node that overruns its own budget.
import { clampRunLimits, outwardSends, validateGraph } from '../../shared/agentGraph.ts'
import type { Graph, GraphEdge, GraphError, GraphNode, RunLimits, RunTrigger } from '../../shared/agentGraph.ts'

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
export interface RunDeps {
  now: () => number
  llm: (cfg: { prompt: string; system?: string; model?: string; temperature?: number }, o: { signal: AbortSignal; ctx: RunCtx }) => Promise<{ text: string; usage: Usage }>
  agent: (
    cfg: { instructions: string; prompt: string; model?: string; temperature?: number; tools: { kind: string }[] },
    o: { signal: AbortSignal; ctx: RunCtx; sendsApproved: boolean; nodeId: string; approveCall: (send: ApprovalSend) => Promise<boolean> }
  ) => Promise<{ text: string; usage: Usage }>
  requestApproval: (req: ApprovalRequest) => Promise<'approve' | 'reject'>
}
export type RunEvent =
  | { type: 'step.start'; nodeId: string }
  | { type: 'step.end'; nodeId: string; ms: number; status: StepStatus }
  | { type: 'awaiting_approval'; stepId: string; sends: ApprovalSend[] }
export type StepStatus = 'ok' | 'skipped' | 'error' | 'rejected'
export interface RunStep {
  nodeId: string
  type: string
  status: StepStatus
  ms: number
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
  const result: RunResult = { status: 'succeeded', output: '', truncated: false, steps: [], usage: { prompt_tokens: 0, completion_tokens: 0 }, artifacts: [], limits }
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
  const onExternalAbort = () => runAbort.abort()
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true })
  const cancelled = () => !!opts.signal?.aborted

  const t0 = deps.now()
  let pausedMs = 0 // time spent waiting for a human does not spend the run budget
  const runElapsed = () => deps.now() - t0 - pausedMs

  let stop: { status: RunStatus; code?: string; message?: string } | null = null
  const halt = (status: RunStatus, code?: string, message?: string) => {
    if (!stop) stop = { status, code, message }
    runAbort.abort()
  }
  let usedSteps = 0
  const inflight = new Map<string, Promise<void>>()

  // the live incoming edges of a node whose upstream has all finished
  const liveEdges = (id: string) =>
    incoming.get(id)!.filter((e) => state.get(e.source) === 'ok' && (byId.get(e.source)!.type !== 'if' || live.get(e.source) === e.sourceHandle))

  // like render, but a reference to a node that has not run yet stays visible instead of vanishing
  const renderKnown = (tpl: string) =>
    tpl.replace(REF, (m, isInput: string | undefined, id: string | undefined) => (isInput ? opts.input : outputs.has(id!) ? outputs.get(id!)! : m))

  let callSeq = 0
  // per running node: stop and restart its timeout around a human wait (the remaining budget carries over, it is not reset)
  const nodeClocks = new Map<string, { pause: () => void; resume: () => void; heldMs: () => number }>()
  // a human wait is neither a node overrun nor spent from the run budget; cancelling the run settles it
  async function askApproval(stepId: string, message: string | undefined, sends: ApprovalSend[], signal: AbortSignal): Promise<'approve' | 'reject'> {
    opts.onEvent?.({ type: 'awaiting_approval', stepId, sends })
    const paused = deps.now()
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_res, rej) => {
      onAbort = () => rej(new Error('aborted'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([deps.requestApproval({ stepId, ...(message ? { message } : {}), sends, signal }), aborted])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      pausedMs += deps.now() - paused
    }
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
          { signal, ctx, sendsApproved: approved.has(node.id), nodeId: node.id, approveCall: async (send) => {
              // the invoker reading a payload is not the node working: its timer stands still until the answer
              const hold = nodeClocks.get(node.id)
              hold?.pause()
              try {
                return (await askApproval(`${node.id}:call:${++callSeq}`, undefined, [send], signal)) === 'approve'
              } finally {
                hold?.resume()
              }
            } }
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
        const decision = await askApproval(node.id, c.message, sends, signal)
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

  async function runNode(node: GraphNode): Promise<void> {
    opts.onEvent?.({ type: 'step.start', nodeId: node.id })
    const start = deps.now()
    const budget = Math.min(limits.nodeTimeoutMs, Math.max(1, limits.runTimeoutMs - runElapsed()))
    const nodeAbort = new AbortController()
    const forward = () => nodeAbort.abort()
    runAbort.signal.addEventListener('abort', forward, { once: true })
    let timedOut = false
    // a human wait is not a node overrun: the `approval` node has no timer, and a per-call approval inside another node
    // pauses it (nodeClocks)
    let timer: ReturnType<typeof setTimeout> | null = null
    let remaining = budget
    let armedAt = 0
    let held = 0
    let heldSince = 0
    const arm = () => {
      armedAt = deps.now()
      timer = setTimeout(() => ((timedOut = true), nodeAbort.abort()), Math.max(1, remaining))
    }
    if (node.type !== 'approval') {
      arm()
      nodeClocks.set(node.id, {
        pause: () => {
          if (timer) clearTimeout(timer)
      nodeClocks.delete(node.id)
          timer = null
          remaining -= deps.now() - armedAt
          heldSince = deps.now()
        },
        resume: () => {
          held += deps.now() - heldSince
          if (!timedOut && !nodeAbort.signal.aborted) arm()
        },
        heldMs: () => held,
      })
    }
    let status: StepStatus = 'ok'
    let errorCode: string | undefined
    try {
      const r = await execute(node, nodeAbort.signal)
      const ms = deps.now() - start - (nodeClocks.get(node.id)?.heldMs() ?? 0)
      if (timedOut || (node.type !== 'approval' && ms > limits.nodeTimeoutMs)) throw new NodeError('node_timeout')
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
      if (cancelled()) {
        status = 'error'
        errorCode = 'cancelled'
        halt('cancelled')
      } else if (e instanceof NodeError && e.code === 'rejected') {
        status = 'rejected'
        halt('rejected')
      } else if (timedOut || (e instanceof NodeError && e.code === 'node_timeout')) {
        errorCode = timedOut && limits.runTimeoutMs - runElapsed() <= 0 ? 'run_timeout' : 'node_timeout'
        halt('failed', errorCode)
      } else {
        errorCode = 'node_failed'
        halt('failed', 'node_failed', e instanceof Error ? e.message : String(e))
      }
      state.set(node.id, 'skipped')
    } finally {
      if (timer) clearTimeout(timer)
      runAbort.signal.removeEventListener('abort', forward)
    }
    const ms = deps.now() - start
    result.steps.push({ nodeId: node.id, type: node.type, status, ms, ...(errorCode ? { errorCode } : {}) })
    opts.onEvent?.({ type: 'step.end', nodeId: node.id, ms, status })
  }

  const skip = (node: GraphNode) => {
    state.set(node.id, 'skipped')
    result.steps.push({ nodeId: node.id, type: node.type, status: 'skipped', ms: 0 })
    opts.onEvent?.({ type: 'step.end', nodeId: node.id, ms: 0, status: 'skipped' })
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
          if (runElapsed() >= limits.runTimeoutMs) return finish(fail('run_timeout'))
          if (usedSteps >= limits.maxSteps) return finish(fail('step_cap'))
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
  return finish(null)

  function finish(early: RunResult | null): RunResult {
    opts.signal?.removeEventListener('abort', onExternalAbort)
    runAbort.abort()
    const s = stop as { status: RunStatus; code?: string; message?: string } | null
    if (early) return early
    if (s) return { ...result, status: s.status, ...(s.code ? { errorCode: s.code } : {}), ...(s.message ? { errorMessage: s.message.slice(0, 300) } : {}), output: cap(replies.join('\n\n'), Math.max(0, limits.maxOutputChars - artifactChars)) }
    const joined = replies.join('\n\n')
    const output = cap(joined, Math.max(0, limits.maxOutputChars - artifactChars))
    if (output.length < joined.length) result.truncated = true
    return { ...result, output }
  }
}
