// Test-only: the run-time invariants of design-agents §6.10 that must hold on EVERY runner result, not only the new tests.
// Named without `.test` so tests/run.mjs does not collect it.
import assert from 'node:assert/strict'
import type { RunResult } from './runner.ts'

export function assertRunInvariants(r: RunResult): void {
  const t = r.timing
  // I1: wall is exactly active + wait
  assert.equal(t.activeMs + t.waitMs, t.wallMs, 'I1: timing.activeMs + timing.waitMs === timing.wallMs')
  // I3: nothing negative; overlapping waits are never summed past what the nodes saw
  assert.ok(t.activeMs >= 0 && t.waitMs >= 0 && t.wallMs >= 0, 'I3: meters are non-negative')
  let sumNodeWait = 0
  for (const s of r.steps) {
    // I2: every step's wall is exactly its active + wait
    assert.equal(s.activeMs + s.waitMs, s.ms, `I2: step ${s.nodeId} activeMs + waitMs === ms`)
    assert.ok(s.activeMs >= 0 && s.waitMs >= 0, `I3: step ${s.nodeId} meters are non-negative`)
    sumNodeWait += s.waitMs
  }
  assert.ok(t.waitMs <= Math.min(sumNodeWait, t.wallMs) + 1e-9, 'I3: run.waitMs <= min(sum of node waits, wall)')
  // I7: the approval count never passes its cap
  assert.ok(t.approvals <= r.limits.maxApprovals, 'I7: approvals <= maxApprovals')
}
