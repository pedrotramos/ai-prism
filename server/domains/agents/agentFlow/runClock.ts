// The run clock (design-agents §6.10, ADR-F): ONE meter set that every time limit of a Studio agent run reads.
// Pure: no imports, no I/O. Time and timers come in through `ClockSource`, so a test drives both with one virtual clock.
//
// Model. A node is OPEN from startActive to stopActive. An open node with at least one open wait is WAITING, otherwise
// ACTIVE. The run is WAITING when some open node waits and no open node is active; otherwise it is ACTIVE (the runner's
// own gaps between nodes count as active, so no time goes unmetered). Every reading advances every meter by the same
// `dt`, so `activeMs + waitMs === wallMs` holds exactly: wall is DERIVED from the two, never summed separately.
//
// Limits. node.activeMs <= nodeMs, run.activeMs <= runActiveMs, run.waitMs <= waitMs, wall <= wallMs. Overlapping waits
// count once; a wait while another node works counts zero. The alarm is ONE timer for the whole run and only wakes the
// clock: the reading decides (a frozen `now` never expires anything, a reading past a budget does even if no timer fired).

export interface ClockSource {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(h: unknown): void
}
export interface RunClockBudgets {
  nodeMs: number
  runActiveMs: number
  waitMs: number
  /** Infinity = none */
  wallMs: number
}
export type Expiry =
  | { code: 'run_deadline' }
  | { code: 'run_timeout' }
  | { code: 'approval_timeout' }
  | { code: 'node_timeout'; nodeId: string }
export interface NodeTiming {
  wallMs: number
  activeMs: number
  waitMs: number
}
export interface RunTiming {
  wallMs: number
  activeMs: number
  waitMs: number
}
export interface WaitHandle {
  readonly nodeId: string
}
export interface RunClock {
  /** opens the node; throws if it is already open */
  startActive(nodeId: string): void
  /** the node must be open; waits nest (a counter per node) */
  beginWait(nodeId: string): WaitHandle
  /** idempotent per handle */
  endWait(h: WaitHandle): void
  /** closes the node's open waits at this reading; idempotent (returns the same value again) */
  stopActive(nodeId: string): NodeTiming
  node(nodeId: string): NodeTiming
  run(): RunTiming
  /** reading-based, same precedence as the alarm: run_deadline > run_timeout > approval_timeout > node_timeout */
  check(): Expiry | null
  /** min(waitMs - run.waitMs, wallMs - run.wallMs), never below 0 */
  waitLeftMs(): number
  /** clears the alarm; readings freeze */
  dispose(): void
}

interface Handle extends WaitHandle {
  ended: boolean
}
interface NodeState {
  open: boolean
  activeMs: number
  waitMs: number
  handles: Set<Handle>
  final: NodeTiming | null
}

const MAX_TIMER_MS = 2 ** 31 - 1

export function createRunClock(src: ClockSource, budgets: RunClockBudgets, onExpire: (e: Expiry) => void): RunClock {
  const nodes = new Map<string, NodeState>()
  let last = src.now()
  let runActive = 0
  let runWait = 0
  let alarm: unknown = null
  let disposed = false
  let expired = false

  const wall = () => runActive + runWait
  const timing = (n: { activeMs: number; waitMs: number }): NodeTiming => ({ wallMs: n.activeMs + n.waitMs, activeMs: n.activeMs, waitMs: n.waitMs })

  // one reading per transition: every meter advances by the same dt (a clock that steps back advances nothing)
  function advance(): void {
    if (disposed) return
    const t = src.now()
    const dt = Math.max(0, t - last)
    last = t
    if (dt === 0) return
    let anyActive = false
    let anyWaiting = false
    for (const n of nodes.values()) {
      if (!n.open) continue
      if (n.handles.size > 0) {
        n.waitMs += dt
        anyWaiting = true
      } else {
        n.activeMs += dt
        anyActive = true
      }
    }
    if (anyWaiting && !anyActive) runWait += dt
    else runActive += dt
  }

  function runIsWaiting(): boolean {
    let anyActive = false
    let anyWaiting = false
    for (const n of nodes.values()) {
      if (!n.open) continue
      if (n.handles.size > 0) anyWaiting = true
      else anyActive = true
    }
    return anyWaiting && !anyActive
  }

  function evaluate(): Expiry | null {
    if (wall() >= budgets.wallMs) return { code: 'run_deadline' }
    if (runActive >= budgets.runActiveMs) return { code: 'run_timeout' }
    if (runWait >= budgets.waitMs) return { code: 'approval_timeout' }
    for (const [nodeId, n] of nodes) if (n.open && n.activeMs >= budgets.nodeMs) return { code: 'node_timeout', nodeId }
    return null
  }

  function rearm(): void {
    if (alarm !== null) {
      src.clearTimer(alarm)
      alarm = null
    }
    if (disposed || expired) return
    let next = budgets.wallMs - wall()
    if (runIsWaiting()) next = Math.min(next, budgets.waitMs - runWait)
    else next = Math.min(next, budgets.runActiveMs - runActive)
    for (const n of nodes.values()) if (n.open && n.handles.size === 0) next = Math.min(next, budgets.nodeMs - n.activeMs)
    if (!Number.isFinite(next)) return
    alarm = src.setTimer(fire, Math.min(MAX_TIMER_MS, Math.max(1, next)))
  }

  // the timer only wakes the clock: the reading decides
  function fire(): void {
    alarm = null
    if (disposed || expired) return
    advance()
    const e = evaluate()
    if (e) {
      expired = true
      onExpire(e)
      return
    }
    rearm()
  }

  const open = (nodeId: string): NodeState => {
    const n = nodes.get(nodeId)
    if (!n || !n.open) throw new Error(`run clock: node ${nodeId} is not open`)
    return n
  }

  return {
    startActive(nodeId) {
      advance()
      if (nodes.get(nodeId)?.open) throw new Error(`run clock: node ${nodeId} is already open`)
      nodes.set(nodeId, { open: true, activeMs: 0, waitMs: 0, handles: new Set(), final: null })
      rearm()
    },
    beginWait(nodeId) {
      advance()
      const n = open(nodeId)
      const h: Handle = { nodeId, ended: false }
      n.handles.add(h)
      rearm()
      return h
    },
    endWait(h) {
      const handle = h as Handle
      if (handle.ended) return
      advance()
      handle.ended = true
      nodes.get(handle.nodeId)?.handles.delete(handle)
      rearm()
    },
    stopActive(nodeId) {
      const n = nodes.get(nodeId)
      if (!n) throw new Error(`run clock: node ${nodeId} was never opened`)
      if (!n.open) return n.final!
      advance()
      for (const h of n.handles) h.ended = true
      n.handles.clear()
      n.open = false
      n.final = timing(n)
      rearm()
      return n.final
    },
    node(nodeId) {
      const n = nodes.get(nodeId)
      if (!n) throw new Error(`run clock: node ${nodeId} was never opened`)
      advance()
      return n.final ?? timing(n)
    },
    run() {
      advance()
      return { wallMs: wall(), activeMs: runActive, waitMs: runWait }
    },
    check() {
      advance()
      return evaluate()
    },
    waitLeftMs() {
      advance()
      return Math.max(0, Math.min(budgets.waitMs - runWait, budgets.wallMs - wall()))
    },
    dispose() {
      if (disposed) return
      advance()
      disposed = true
      if (alarm !== null) src.clearTimer(alarm)
      alarm = null
    },
  }
}
