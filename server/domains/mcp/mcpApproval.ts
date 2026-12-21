// C-06: the approval of a model-issued WRITE MCP call. The turn pauses, emits a `tool_approval` event, and waits on a record that only the turn's
// owner can decide, once, with the nonce that event carried. A deny, a timeout or a stopped turn all end the wait; only an explicit approval lets
// the call go out. Nothing the model writes or a tool returns can decide it: the decision is a separate authenticated request (POST
// /api/tool-approvals/:id/decision) that never passes through the model.
//
// The store is an interface so the turn does not care where the record lives: server/db/mcpApprovals.ts keeps it in Postgres (so the decision may
// reach ANY instance, like a turn cancel), memoryApprovalStore() is the same contract in memory for the tests.
import { createHash, randomBytes } from 'node:crypto'

export type ApprovalDecision = 'approve' | 'deny'
export type ApprovalOutcome = 'approved' | 'denied' | 'timeout'

/** What the user is shown: the server and tool by name, never the model's description of them. */
export interface ApprovalRecordInput {
  server: string
  tool: string
  args: unknown
  toolCallId: string
  /** the chat the call belongs to, when there is one */
  sessionId?: string | number | null
}
export interface CreatedApproval {
  id: string
  /** returned ONCE, in the event to the owner; only its hash is stored */
  nonce: string
  expiresAt: string
}
export interface ApprovalStore {
  create(owner: string, token: string, rec: ApprovalRecordInput): Promise<CreatedApproval>
  /** true only for the owner, a matching nonce and a still-pending, unexpired record: one decision per record */
  decide(owner: string, token: string, id: string, nonce: string, decision: ApprovalDecision): Promise<boolean>
  /** resolves with the outcome; rejects with the signal's reason when the turn is stopped first */
  wait(owner: string, token: string, id: string, opts: { signal?: AbortSignal }): Promise<ApprovalOutcome>
}

const MIN_TIMEOUT_MS = 5_000
const MAX_TIMEOUT_MS = 15 * 60_000
const DEFAULT_TIMEOUT_MS = 120_000
/** how long the owner has to answer; MCP_APPROVAL_TIMEOUT_MS, clamped to 5 s .. 15 min */
export function approvalTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MCP_APPROVAL_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n))) : DEFAULT_TIMEOUT_MS
}

export const hashNonce = (nonce: string): string => createHash('sha256').update(nonce).digest('hex')
export const newNonce = (): string => randomBytes(24).toString('base64url')

const PREVIEW_MAX = 2000
/** The arguments as a string for the card: pretty JSON, truncated. It is TEXT: the client never renders it as HTML. */
export function previewArgs(args: unknown): { text: string; truncated: boolean } {
  let s: string
  try {
    s = JSON.stringify(args ?? {}, null, 2) ?? '{}'
  } catch {
    s = '[unserializable]'
  }
  return s.length > PREVIEW_MAX ? { text: s.slice(0, PREVIEW_MAX), truncated: true } : { text: s, truncated: false }
}

/** A refusal the model sees as the tool's error: a stable `[code]` prefix and a plain sentence. */
export class McpWriteRefused extends Error {
  readonly code: 'mcp_write_declined' | 'mcp_write_headless'
  constructor(code: 'mcp_write_declined' | 'mcp_write_headless', message: string) {
    super(`[${code}] ${message}`)
    this.name = 'McpWriteRefused'
    this.code = code
  }
}

export const DECLINED_MESSAGE = 'The user declined this action (or did not answer in time). The tool was NOT run; do not retry it, and tell the user it was not done.'
export const HEADLESS_MESSAGE = 'This is an unattended run: a tool that can change something outside this app needs a person to approve it, and nobody is here. The tool was NOT run.'

export interface AskInput {
  store: ApprovalStore
  owner: string
  token: string
  call: ApprovalRecordInput
  send: (e: Record<string, unknown>) => void
  signal?: AbortSignal
}

/** Create the record, tell the owner (SSE), wait. Returns the outcome; throws only when the turn is stopped. */
export async function askMcpWriteApproval({ store, owner, token, call, send, signal }: AskInput): Promise<ApprovalOutcome> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  const rec = await store.create(owner, token, call)
  const preview = previewArgs(call.args)
  send({
    type: 'tool_approval',
    approvalId: rec.id,
    nonce: rec.nonce,
    toolCallId: call.toolCallId,
    server: call.server,
    tool: call.tool,
    args: preview.text,
    argsTruncated: preview.truncated,
    expiresAt: rec.expiresAt,
  })
  return store.wait(owner, token, rec.id, { signal })
}

/** The contract in memory (tests, and the reference for the Postgres store). */
export function memoryApprovalStore({ timeoutMs = approvalTimeoutMs() }: { timeoutMs?: number } = {}): ApprovalStore {
  interface Rec { owner: string; nonceHash: string; state: 'pending' | 'approved' | 'denied'; expiresAt: number; waiters: Set<() => void> }
  const recs = new Map<string, Rec>()
  let seq = 0
  const settled = (r: Rec): ApprovalOutcome | null => (r.state === 'approved' ? 'approved' : r.state === 'denied' ? 'denied' : Date.now() >= r.expiresAt ? 'timeout' : null)
  return {
    async create(owner, _token, _rec) {
      const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
      const nonce = newNonce()
      const expiresAt = Date.now() + timeoutMs
      recs.set(id, { owner, nonceHash: hashNonce(nonce), state: 'pending', expiresAt, waiters: new Set() })
      return { id, nonce, expiresAt: new Date(expiresAt).toISOString() }
    },
    async decide(owner, _token, id, nonce, decision) {
      const r = recs.get(id)
      if (!r || r.owner !== owner || r.state !== 'pending' || Date.now() >= r.expiresAt || r.nonceHash !== hashNonce(String(nonce))) return false
      r.state = decision === 'approve' ? 'approved' : 'denied'
      for (const w of r.waiters) w()
      return true
    },
    wait(owner, _token, id, { signal }) {
      const r = recs.get(id)
      if (!r || r.owner !== owner) return Promise.resolve('denied')
      return new Promise<ApprovalOutcome>((resolve, reject) => {
        const done = settled(r)
        if (done) return resolve(done)
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = () => { clearTimeout(timer); r.waiters.delete(onChange); signal?.removeEventListener('abort', onAbort) }
        const onChange = () => { const s = settled(r); if (s) { finish(); resolve(s) } }
        const onAbort = () => { finish(); reject(signal!.reason ?? new DOMException('The operation was aborted.', 'AbortError')) }
        r.waiters.add(onChange)
        signal?.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(onChange, Math.max(0, r.expiresAt - Date.now()) + 1)
        if (signal?.aborted) onAbort()
      })
    },
  }
}
