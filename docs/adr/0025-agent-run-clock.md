# ADR 0025: One run clock for Studio agents: active time and waiting time

- **Status:** Accepted
- **Date:** 2026-12-10
- **Scope:** `server/agentFlow/runClock.ts`, `server/agentFlow/runner.ts`, `shared/agentGraph.ts`

## Context

A run can wait for a person (an approval). The first design kept a per-node pause and a summed run pause, and they
disagreed: elapsed time could go negative when approvals overlapped, and a human wait was counted after a real-clock
answer. A single wall limit would fail most runs that wait for approval.

## Decision

**A `RunClock` with an active meter and a wait meter, both read from one `now()`.** Every reading advances every meter
by the same step, so active plus wait equals wall exactly; wall is derived, never summed apart. Work budgets
(`nodeTimeoutMs`, `runTimeoutMs`, 120 s and 270 s by default) meter active time. Waiting has its own `maxWaitMs`
(300 s) and `maxApprovals` (20). Overlapping waits count once, and a wait while another node works counts zero. The
caller's wall budget (`agent_studio_wall_budget_ms`, 570 s by default, inside the 600 s turn ceiling) is never paused.
There is one alarm timer; it only wakes the clock, and the reading decides whether anything expired. Timers and `now`
are injected, so tests drive one virtual clock.

## Consequences

- A run that waits for a person is not charged for the wait against its work budget, and still ends.
- The three numbers a person sees (total, working, waiting) always add up.

## Rejected

- **Patching the two mechanisms.** The disagreement is structural.
- **Wall-only budgets.** They fail runs that wait for approval.
- **Checkpoint and resume at every approval.** It is the better long-term design (a run may outlive the request) and is
  left for later; the clock is compatible with it.

## Rollback

None needed; the clock has no switch. Limits are bounded by `RUN_LIMIT_CAPS`.
