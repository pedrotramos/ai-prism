// The one place `candidate_N` ids are handed out (server/domains/chat/turn.ts for tool results and attached files, scripts/chart-eval.mjs for the CH9 eval): numbered from
// the session-wide counter in arrival order, then joined to the session's items. Mutates `state` and the candidates in place, as the turn always did.
type Candidate = { id?: unknown; [k: string]: unknown }

export function allocateCandidateIds(state: { nextId: number; items: unknown[] }, candidates: Candidate[]): void {
  if (!candidates.length) return
  candidates.forEach((c) => (c.id = `candidate_${state.nextId++}`))
  state.items.push(...candidates)
}
