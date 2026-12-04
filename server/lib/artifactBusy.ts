// 409 <kind>_busy, one shape for deck, spreadsheet and document (design-versioning.md §4.7): another edit holds the artifact (the AI edit, the chat's own
// update_* turn, the visual review). The route's own lease check and the database's 55006 backstop (the head trigger, aipv_head_before) both end here.
// The body is { error, code, message, phase, retryAfterMs } and nothing else, so it can never carry content.
import { ARTIFACT_LEASE_SECONDS } from '../../shared/artifactVersions.ts'
import type { VersionedKind } from '../../shared/artifactVersions.ts'

/** SQLSTATE of PostgreSQL's object_in_use: what the head trigger raises for a content write under a live lease that is not the holder's. */
export const LEASE_BUSY_SQLSTATE = '55006'

/** Whether `e` is the head trigger's lock (by SQLSTATE: the message and detail are never read). */
export const isLeaseBusy = (e: unknown): boolean => (e as { code?: unknown } | null | undefined)?.code === LEASE_BUSY_SQLSTATE

export interface BusyInfo {
  phase: 'generating' | 'reviewing'
  retryAfterMs: number
}

const DEFAULT_RETRY_MS = 2000
const MESSAGES: Record<VersionedKind, string> = {
  deck: 'outra edição com IA está em andamento neste deck; tente de novo em instantes',
  spreadsheet: 'outra edição com IA está em andamento nesta planilha; tente de novo em instantes',
  document: 'outra edição com IA está em andamento neste documento; tente de novo em instantes',
}

/** The body of a 409 <kind>_busy. `info` null (the lease lapsed between the refusal and the read) still carries a phase and a delay. */
export function busyBody(kind: VersionedKind, info: Partial<BusyInfo> | null | undefined) {
  const phase = info?.phase === 'reviewing' ? 'reviewing' : 'generating'
  const ms = Number.isFinite(info?.retryAfterMs) && (info!.retryAfterMs as number) > 0 ? Math.min(Math.ceil(info!.retryAfterMs as number), ARTIFACT_LEASE_SECONDS * 1000) : DEFAULT_RETRY_MS
  return { error: `${kind}_busy`, code: `${kind}_busy`, message: MESSAGES[kind], phase, retryAfterMs: ms }
}
