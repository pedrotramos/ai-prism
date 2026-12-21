// Test-only: runGraph with the run-time invariants (./invariants.ts) asserted on every result, so no runner test can skip them.
// Named without `.test` so tests/run.mjs does not collect it.
import { runGraph as rawRunGraph } from './runner.ts'
import { assertRunInvariants } from './invariants.ts'

export const runGraph = async (...a: Parameters<typeof rawRunGraph>): ReturnType<typeof rawRunGraph> => {
  const r = await rawRunGraph(...a)
  assertRunInvariants(r)
  return r
}
