// The proposal card's click (sched-t6, design-runner.md 4.2): the only request the card ever makes. Pure: fetch is injected.
// The body is the text, the cadence and the language: the server decides the status (active only with an active bridge) and re-checks the envelope.

export interface ProposalCadence {
  freq: 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly'
  minute: number
  tz: string
  hour?: number
  weekday?: number
  monthday?: number
}

/** The `schedule-proposal` block the server stages (server/scheduleTool.ts). `refusal` is set when the envelope or the input refused it. */
export interface ProposalBlock {
  type: 'schedule-proposal'
  proposalId: string
  name: string
  prompt: string
  cadence: ProposalCadence | null
  cadenceLabel: string
  nextRunAt: string | null
  language?: 'pt' | 'en' | 'es'
  refusal?: string
}

export type AcceptResult =
  | { kind: 'created'; id: string; needsActivation: boolean }
  | { kind: 'exists'; id: string; needsActivation: boolean }
  | { kind: 'refused'; code: string }
  | { kind: 'failed' }

export function acceptBody(b: ProposalBlock) {
  return { name: b.name, prompt: b.prompt, cadence: b.cadence, language: b.language }
}

export async function acceptProposal(b: ProposalBlock, doFetch: typeof fetch = (...a) => fetch(...a)): Promise<AcceptResult> {
  if (b.refusal) return { kind: 'refused', code: b.refusal }
  try {
    const r = await doFetch('/api/schedules/proposals/accept', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(acceptBody(b)) })
    const body = (await r.json().catch(() => ({}))) as { id?: string; code?: string; needsActivation?: boolean; alreadyCreated?: boolean }
    if (r.status === 201 && body.id) return { kind: 'created', id: String(body.id), needsActivation: body.needsActivation === true }
    if (r.status === 200 && body.id) return { kind: 'exists', id: String(body.id), needsActivation: body.needsActivation === true }
    if ((r.status === 409 || r.status === 422 || r.status === 404 || r.status === 400) && body.code) return { kind: 'refused', code: body.code }
    return { kind: 'failed' }
  } catch {
    return { kind: 'failed' }
  }
}

const REFUSALS = new Set(['schedule_too_frequent', 'schedule_limit', 'schedule_invalid', 'timezone_invalid', 'schedules_disabled', 'name_invalid', 'prompt_invalid'])
export const refusalKey = (code: string) => `schedules.proposal.refused.${REFUSALS.has(code) ? code : 'generic'}`
