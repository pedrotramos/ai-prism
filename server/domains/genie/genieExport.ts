// Full Genie result export (item 34): re-run the SQL a Genie One answer ran, as the CALLER, and stream the complete result as CSV.
//
// What Genie shows the app is 50 sample rows (5,000 in its own inline chunk). The complete result is obtained by running the stored SQL
// again on the Statement Execution API (EXTERNAL_LINKS + CSV) with the caller's OWN token, so Unity Catalog row filters and masks apply
// exactly as they do in Genie, and streamed to the browser with back-pressure (server/csvStream.ts); the file is never held in memory.
//
// Safety rules, each with a test (server/domains/genie/genieExport.test.ts and the files it names):
//   - READ-ONLY IS DATABRICKS' (D30). The export statement runs with the caller's token exchanged for `sql:restricted-query` (server/domains/genie/genieReadOnlyToken.ts):
//     the workspace refuses DML, DDL and volume access in that session. A text scanner cannot prove a SELECT has no side effects, so none is relied on. That
//     one POST is the only request the restricted token makes; the caller's own token (same user) does the non-executing calls the restricted one is refused
//     on (status, chunks, cancel), and never executes SQL. If the exchange fails there is no fallback: 503 readonly_unavailable and no statement;
//   - provenance: the SQL is only ever the exact bytes of Genie's typed query item, stored server-side at tool time, never sent to the client, never
//     rewritten; the client names (message, call, item), never SQL. An item is exportable only if Genie's own statement SUCCEEDED (genieState);
//   - the stored SQL is checked for SHAPE only (server/readOnlySql.ts): one SELECT / WITH ... SELECT statement;
//   - the user token goes only to the workspace host (DATABRICKS_HOST); the presigned storage links are fetched WITHOUT Authorization,
//     must be https, are fetched just in time, and are never returned to the client or logged;
//   - an export belongs to its starter (in-memory registry bound to the e-mail, random 128-bit id, 15-minute TTL), and access to its source chat is
//     re-checked on every request;
//   - a client that leaves, a deadline that passes, or a DELETE cancels the statement;
//   - the file is capped (GENIE_EXPORT_MAX_BYTES, default and ceiling 1 GiB, like Genie's own export).
import { createHash, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Response } from 'express'

import { CsvGuard } from '../../csvStream.ts'
import { isSingleSelectStatement } from '../../readOnlySql.ts'
import { exchangeForRestrictedToken, DEFAULT_EXCHANGE_TIMEOUT_MS } from './genieReadOnlyToken.ts'
import type { CsvColumn } from '../../csvStream.ts'
import { actorHash } from '../../audit.ts'
import { logger } from '../../log.ts'
import { queryTagsFor } from '../../resourceTags.ts'
import { REFS_MAX_COLUMNS, REFS_MAX_ITEMS, REFS_MAX_LINK_CHARS, REFS_MAX_NAME_CHARS, REFS_MAX_SQL_CHARS, REFS_MAX_TYPE_CHARS } from '../chat/resultRefsBudget.ts'

// ---- the switch ----------------------------------------------------------------------------------------------------------------------

/**
 * D31: the full-result export ships OFF. It is on only when GENIE_FULL_EXPORT is exactly `on` (trimmed, any case); unset, empty, `off` and any other
 * value mean off, and an off feature answers 404 as if it did not exist. The operator turns it on after the P1b check on a deployed build
 * (docs/operations.md §6.20). One function, read per request, so the routes and the messages payload cannot disagree.
 */
export function genieFullExportEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return String(env.GENIE_FULL_EXPORT ?? '').trim().toLowerCase() === 'on'
}

// ---- what is stored with a tool call (chat_tool_calls.result_refs, migration 0035) ------------------------------------------------

export type ResultColumn = CsvColumn
export type GenieResultRef =
  | { kind: 'genie-one'; conversationId: string; responseId: string; itemId: string; sql: string; genieState: 'SUCCEEDED'; columns: ResultColumn[]; inlineRows: number; truncated: boolean }
  | { kind: 'genie-space'; spaceId: string; conversationId: string; messageId: string; attachmentId: string; columns: ResultColumn[]; inlineRows: number; truncated: boolean }
export interface ToolResultRefs {
  deepLink: string | null
  items: GenieResultRef[]
}

export const MAX_REF_ITEMS = REFS_MAX_ITEMS
export const MAX_REF_SQL_CHARS = REFS_MAX_SQL_CHARS
const GIB = 1024 ** 3

// ---- capture at tool time -----------------------------------------------------------------------------------------------------------

export interface QueryProbe {
  columns: ResultColumn[]
  totalRowCount: number | null
  truncated: boolean
  /** genie_get_query_result: rows are available (Genie's own statement SUCCEEDED) */
  ready: boolean
  /** genie_get_query_result `statement_state` of Genie's own statement (SUCCEEDED, RUNNING, FAILED, ...), null when it does not say */
  statementState: string | null
}
interface GenieOneStructured {
  conversation_id?: unknown
  response_id?: unknown
  deep_link?: unknown
  query_items?: unknown
}

function sameWorkspaceLink(link: unknown, host: string): string | null {
  if (typeof link !== 'string' || !link || link.length > REFS_MAX_LINK_CHARS) return null
  try {
    const u = new URL(link)
    const h = new URL(host.startsWith('http') ? host : `https://${host}`)
    if (u.protocol !== h.protocol || u.host !== h.host) return null
    return u.toString()
  } catch {
    return null
  }
}

/**
 * The refs of a Genie One answer, from its final structuredContent: the deep link (same workspace host only) and every query item that is ONE
 * select (shape check, at most 4) AND whose Genie statement SUCCEEDED. `probe` asks genie_get_query_result for 1 row to learn the columns, Genie's own
 * statement state and whether Genie's copy is truncated (an MCP call, never an LLM call). An item whose probe fails, is not ready, or says anything
 * but SUCCEEDED is NOT kept (its SQL is not stored): such an answer offers the deep link only. The SQL is stored byte for byte. Null when there is
 * nothing to keep (no link and no item).
 */
export async function buildGenieOneRefs(
  structured: GenieOneStructured | null | undefined,
  { host, probe }: { host: string; probe: (itemId: string) => Promise<QueryProbe | null> }
): Promise<ToolResultRefs | null> {
  if (!structured || typeof structured !== 'object') return null
  const deepLink = sameWorkspaceLink(structured.deep_link, host)
  const conversationId = typeof structured.conversation_id === 'string' ? structured.conversation_id : ''
  const responseId = typeof structured.response_id === 'string' ? structured.response_id : ''
  const raw = Array.isArray(structured.query_items) ? structured.query_items : []
  const picked = raw
    .filter((q): q is { item_id: string; sql: string } => !!q && typeof q.item_id === 'string' && !!q.item_id && typeof q.sql === 'string' && q.sql.length <= MAX_REF_SQL_CHARS && isSingleSelectStatement(q.sql))
    .slice(0, MAX_REF_ITEMS)
  const probed = conversationId && responseId
    ? await Promise.all(
        picked.map(async (q): Promise<GenieResultRef | null> => {
          let got: QueryProbe | null = null
          try {
            got = await probe(q.item_id)
          } catch {
            got = null
          }
          if (!got || got.ready !== true || got.statementState !== 'SUCCEEDED') return null // I5: Genie's own statement did not succeed: not exportable
          return {
            kind: 'genie-one', conversationId, responseId, itemId: q.item_id, sql: q.sql, genieState: 'SUCCEEDED',
            columns: (got.columns ?? []).slice(0, REFS_MAX_COLUMNS).map((c) => ({ name: String(c.name).slice(0, REFS_MAX_NAME_CHARS), ...(c.type ? { type: String(c.type).slice(0, REFS_MAX_TYPE_CHARS) } : {}) })),
            inlineRows: got.totalRowCount ?? 0,
            truncated: got.truncated === true,
          }
        })
      )
    : []
  const items = probed.filter((x): x is GenieResultRef => x !== null)
  if (!deepLink && !items.length) return null
  return { deepLink, items }
}

/** What GET messages may say about a call's refs: never the SQL, only what the buttons need. */
export function summarizeRefs(refs: unknown): { deepLink: string | null; items: { item: number; columns: string[]; inlineRows: number; truncated: boolean }[] } | null {
  const r = refs as ToolResultRefs | null
  if (!r || typeof r !== 'object' || !Array.isArray(r.items)) return null
  return {
    deepLink: typeof r.deepLink === 'string' ? r.deepLink : null,
    items: r.items.map((it, item) => ({ item, columns: (it.columns || []).map((c) => c.name), inlineRows: Number(it.inlineRows) || 0, truncated: it.truncated === true })),
  }
}

// ---- the link between a `table` block and a result ----------------------------------------------------------------------------------

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase()

/** The same set of column names (case-insensitive, trimmed, any order); an empty set never matches. */
export function columnsMatch(blockColumns: unknown[], refColumns: { name: string }[]): boolean {
  if (!blockColumns.length || blockColumns.length !== refColumns.length) return false
  const a = blockColumns.map(norm).sort()
  const b = refColumns.map((c) => norm(c.name)).sort()
  return a.every((x, i) => x === b[i])
}

export interface CallRefsForBlocks {
  callId: string
  items: { columns: { name: string }[]; inlineRows: number; truncated: boolean }[]
}
export interface FullResultLink {
  callId: string
  item: number
  inlineRows: number
  truncated: boolean
}

/**
 * Adds `fullResult` to the `table` blocks of a turn whose column set equals a ref's column set from the same turn. Deterministic: the
 * model is never asked. A block that matches nothing is returned as it is (the button still lives on the Genie tool step).
 */
export function linkFullResults<B extends { type?: string; columns?: unknown }>(blocks: B[], calls: CallRefsForBlocks[]): (B & { fullResult?: FullResultLink })[] {
  return blocks.map((b) => {
    if (b?.type !== 'table' || !Array.isArray(b.columns)) return b
    for (const call of calls) {
      const item = call.items.findIndex((it) => columnsMatch(b.columns as unknown[], it.columns))
      if (item >= 0) {
        const it = call.items[item]!
        return { ...b, fullResult: { callId: call.callId, item, inlineRows: it.inlineRows, truncated: it.truncated } }
      }
    }
    return b
  })
}

// ---- the export service -------------------------------------------------------------------------------------------------------------

export type ExportErrorCode = 'not_exportable' | 'too_many' | 'no_warehouse' | 'readonly_unavailable' | 'permission' | 'timeout' | 'failed' | 'cancelled' | 'not_ready' | 'busy'
export class GenieExportError extends Error {
  readonly code: ExportErrorCode
  readonly status: number
  constructor(code: ExportErrorCode, status: number, message?: string) {
    super(message || code)
    this.code = code
    this.status = status
  }
}

export interface ExportAuditEvent {
  event: 'genie_full_export'
  actorHash: string
  kind: string
  outcome: 'completed' | 'aborted' | 'failed'
  rows: number
  bytes: number
  truncated: boolean
  durationMs: number
  statementHash: string
}

export interface ExportServiceDeps {
  fetch?: typeof fetch
  env?: Record<string, string | undefined>
  allowInsecureLinks?: boolean
  audit?: (e: ExportAuditEvent) => void
  pollMs?: number
  prepareDeadlineMs?: number
  /** the token exchange (D30) is cut at this, or at the preparation deadline if that is shorter */
  exchangeTimeoutMs?: number
  idleTimeoutMs?: number
  maxConcurrent?: number
  ttlMs?: number
  now?: () => number
}

export interface ExportSource {
  sessionId: string
  messageId: string
  callId: string
}

interface Entry {
  id: string
  email: string
  token: string
  kind: string
  title: string | null
  /** the chat, message and tool call the export came from: access to THIS source is re-checked on every request (D24: a removed member loses it) */
  source: ExportSource
  statementId: string
  state: 'running' | 'ready' | 'failed'
  error?: ExportErrorCode
  startedAt: number
  endedAt?: number
  expiresAt: number
  rows?: number
  bytes?: number
  truncated?: boolean
  columns: ResultColumn[]
  totalChunks: number
  streaming: boolean
  cancelled: boolean
  ac: AbortController
}

interface StatementJson {
  statement_id?: string
  status?: { state?: string; error?: { error_code?: string; message?: string } }
  manifest?: { total_chunk_count?: number; total_row_count?: number; truncated?: boolean; schema?: { columns?: { name: string; type_name?: string; type_text?: string }[] } }
  external_links?: { external_link?: string; http_headers?: Record<string, string> }[]
  error_code?: string
  message?: string
}

const TTL_MS = 15 * 60 * 1000
const CANCEL_TIMEOUT_MS = 15_000
const PERMISSION_RE = /permission|not authorized|unauthori[sz]ed|does not have|insufficient|access denied|denied/i

/** The byte cap: 1 GiB by default and as a ceiling; GENIE_EXPORT_MAX_BYTES can only lower it. */
export function exportMaxBytes(env: Record<string, string | undefined>): number {
  const n = Number(env.GENIE_EXPORT_MAX_BYTES)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), GIB) : GIB
}

/** A header-safe .csv name from a chat title: ASCII letters, digits, space, dot, dash and underscore. */
export function exportFileName(title: string | null | undefined): string {
  const base = String(title || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return `${base && /[A-Za-z0-9]/.test(base) ? base : 'resultado-genie'}.csv`
}

// What may reach a log line from an untrusted source: a code from this list or `other`, never the text the peer sent. A workspace `error_code` or
// an error's `code`/`name` is attacker-influenced data (a crafted one can look like a token), so a regex on its shape is not a boundary; a list is.
const WORKSPACE_CODES = new Set([
  'NOT_FOUND', 'PERMISSION_DENIED', 'RESOURCE_DOES_NOT_EXIST', 'INVALID_PARAMETER_VALUE', 'BAD_REQUEST', 'INTERNAL_ERROR', 'TEMPORARILY_UNAVAILABLE',
  'UNAUTHENTICATED', 'RESOURCE_EXHAUSTED', 'DEADLINE_EXCEEDED', 'UNAVAILABLE', 'ABORTED',
])
const NODE_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED', 'EPROTO',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_STREAM_PREMATURE_CLOSE',
  'TimeoutError', 'AbortError', 'TypeError',
])
// The undici error codes, EXACT (checked against the undici bundled with Node 22.22.3). A prefix match would let a crafted `Error.name` such as
// `UND_ERR_ACCESS_TOKEN` through; anything not listed is `other`.
const UNDICI_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED', 'UND_ERR_ABORTED',
  'UND_ERR_RESPONSE_STATUS_CODE', 'UND_ERR_INFO', 'UND_ERR_REQ_CONTENT_LENGTH_MISMATCH', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'UND_ERR_NOT_SUPPORTED',
  'UND_ERR_INVALID_ARG', 'UND_ERR_INVALID_RETURN_VALUE', 'UND_ERR_HEADERS_OVERFLOW', 'UND_ERR_RES_EXCEEDED_MAX_SIZE', 'UND_ERR_PRX_TLS',
])
/**
 * The class of a link's scheme, for the log: one of a FIXED list, never the value (a presigned link is a credential). `relative` is a path with no scheme;
 * everything that is not one of the named schemes is `other`.
 */
function linkSchemeClass(raw: string): 'https' | 'http' | 'dbfs' | 's3' | 'relative' | 'other' {
  const m = /^([A-Za-z][A-Za-z0-9+.-]{0,15}):/.exec(raw.trim())
  if (m) {
    const scheme = m[1]!.toLowerCase()
    return scheme === 'https' || scheme === 'http' || scheme === 'dbfs' || scheme === 's3' ? scheme : 'other'
  }
  return /^\/(?!\/)/.test(raw.trim()) ? 'relative' : 'other'
}

type StorageHostClass = 'aws' | 'azure' | 'gcs' | 'workspace' | 'ip' | 'localhost' | 'other'
/**
 * The class of a link's host, for the upgrade decision and for the log (a FIXED list, never the host: a presigned link is a credential). Exact suffix matching
 * on the PARSED hostname, never a substring: `evil.amazonaws.com.attacker.io` and `amazonaws.com.evil.example` are `other`. IPs and localhost are checked
 * first: they are never upgraded, whatever the workspace host is.
 */
function storageHostClass(hostname: string, workspaceHostname: string): StorageHostClass {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (isIP(h)) return 'ip'
  if (h === 'localhost' || h.endsWith('.localhost')) return 'localhost'
  if (workspaceHostname && h === workspaceHostname.toLowerCase().replace(/\.$/, '')) return 'workspace'
  if (h.endsWith('.amazonaws.com')) return 'aws'
  if (h.endsWith('.blob.core.windows.net') || h.endsWith('.dfs.core.windows.net')) return 'azure'
  if (h === 'storage.googleapis.com') return 'gcs'
  return 'other'
}

/** A workspace `error_code` to log: an allowlisted code, `other` for anything else, empty when there is none. */
function workspaceCode(c: unknown): string {
  if (typeof c !== 'string' || !c) return ''
  return WORKSPACE_CODES.has(c) ? c : 'other'
}
/** The code of a failed fetch or stream (`ECONNRESET`, `ENOTFOUND`, `UND_ERR_*`, an error name): allowlisted, else `other`; never the error's message (it can carry a host). */
function networkCode(err: unknown): string {
  const e = err as { cause?: { code?: unknown }; code?: unknown; name?: unknown } | null
  for (const c of [e?.cause?.code, e?.code, e?.name]) if (typeof c === 'string' && (NODE_CODES.has(c) || UNDICI_CODES.has(c))) return c
  return 'other'
}

/**
 * The workspace base URL from DATABRICKS_HOST for API calls: a real URL parse, scheme case-insensitive, `https://` when there is none, path kept, trailing
 * slashes dropped. Unparseable -> ''.
 */
function hostOf(env: Record<string, string | undefined>): string {
  const raw = String(env.DATABRICKS_HOST || '').trim()
  if (!raw) return ''
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    return `${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * The hostname the `workspace` host class trusts (the TRUST ANCHOR for upgrading an http link), parsed strictly from DATABRICKS_HOST:
 * `[http(s)://]<host>[:<port>][/path]` (scheme case-insensitive, exactly two slashes when given), then a real URL parse. The hostname must have a dot and be
 * neither an IP nor localhost, and carry no userinfo. Anything else (`http:/abc`, `https:abc`, `https:///abc`, `abc`, `10.0.0.1`) -> '': the class matches
 * nothing (fails closed), and never a bogus host such as a scheme. Separate from hostOf, which only builds the API base URL.
 */
function workspaceHostnameOf(env: Record<string, string | undefined>): string {
  const raw = String(env.DATABRICKS_HOST || '').trim()
  if (!/^(?:https?:\/\/)?[^\s/:?#@\\]+(?::\d+)?(?:\/.*)?$/i.test(raw)) return ''
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
    const h = u.hostname.replace(/^\[|\]$/g, '')
    if (!h.includes('.') || isIP(h) || h === 'localhost' || h.endsWith('.localhost')) return ''
    return h
  } catch {
    return ''
  }
}

export function createExportService(deps: ExportServiceDeps = {}) {
  const env = deps.env ?? process.env
  const doFetch = deps.fetch ?? fetch
  const wsHostname = workspaceHostnameOf(env)
  const pollMs = deps.pollMs ?? 2000
  const prepareDeadlineMs = deps.prepareDeadlineMs ?? 10 * 60 * 1000
  const idleTimeoutMs = deps.idleTimeoutMs ?? 60_000
  const exchangeTimeoutMs = deps.exchangeTimeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS
  const maxConcurrent = deps.maxConcurrent ?? 2
  const ttlMs = deps.ttlMs ?? TTL_MS
  const now = deps.now ?? Date.now
  const audit = deps.audit ?? ((e: ExportAuditEvent) => logger.info('genie_full_export', e as unknown as Record<string, unknown>))
  const registry = new Map<string, Entry>()

  const ws = (token: string, path: string, init: RequestInit = {}, signal?: AbortSignal) =>
    doFetch(`${hostOf(env)}${path}`, {
      ...init,
      signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    })

  function sweep() {
    const t = now()
    for (const [id, e] of registry) {
      if (e.expiresAt > t) continue
      if (e.state === 'running') void cancelStatement(e)
      e.ac.abort()
      registry.delete(id)
    }
  }

  async function cancelStatement(e: Entry): Promise<void> {
    try {
      await ws(e.token, `/api/2.0/sql/statements/${encodeURIComponent(e.statementId)}/cancel`, { method: 'POST', body: '{}' }, AbortSignal.timeout(CANCEL_TIMEOUT_MS))
    } catch {
      /* best effort: the statement also times out on its own */
    }
  }

  const failure = (j: StatementJson | null, status: number): GenieExportError => {
    const code = j?.error_code || j?.status?.error?.error_code || ''
    const text = `${j?.message || ''} ${j?.status?.error?.message || ''}`
    // D30: what the restricted (read-only) session refuses is not something this export can do, whoever asks: DML/DDL ("read-only session mode",
    // OP_NOT_SUPPORTED_READ_ONLY) and volume access (P1: PERMISSION_DENIED ... READ VOLUME). Checked BEFORE the generic permission case on purpose
    if (/OP_NOT_SUPPORTED_READ_ONLY/.test(code) || /read-only|OP_NOT_SUPPORTED_READ_ONLY|does not have (READ|WRITE) VOLUME/i.test(text)) return new GenieExportError('not_exportable', 409)
    // Databricks reports a missing grant as HTTP 200 with a FAILED statement ("PERMISSION_DENIED: ... does not have SELECT on ..."), not only as a 403
    if (status === 401 || status === 403 || /PERMISSION_DENIED|INSUFFICIENT_PERMISSIONS|UNAUTHORIZED/i.test(code) || /PERMISSION_DENIED|INSUFFICIENT_PERMISSIONS|does not have (USE|SELECT|READ|WRITE|EXECUTE|MODIFY|CREATE|ALL)\b|not authorized/i.test(text)) {
      return new GenieExportError('permission', 403)
    }
    return new GenieExportError('failed', 502)
  }

  /**
   * Why a download failed, for the operator: the stage, the status of the answer we give (`status`), what the peer said (`upstream_status=`, in the text:
   * the logger writes a fixed set of fields) and an allowlisted code. Never the link or its signature, a token, the SQL or the peer's message text.
   * Returns the error the route answers (502 failed) for the stages that answer it.
   */
  const fileFailed = (stage: string, d: { status: number; upstream?: number; code?: string }): GenieExportError => {
    const detail = [d.code, d.upstream != null ? `upstream_status=${d.upstream}` : ''].filter(Boolean).join(', ')
    logger.warn(`genie_export_file_failed (${stage}${detail ? `: ${detail}` : ''})`, { status: d.status })
    return new GenieExportError('failed', 502)
  }

  function finishReady(e: Entry, j: StatementJson) {
    const m = j.manifest || {}
    e.columns = (m.schema?.columns || []).map((c) => ({ name: c.name, type: c.type_name || c.type_text }))
    e.totalChunks = Number(m.total_chunk_count) || 0
    e.rows = Number(m.total_row_count) || 0
    e.truncated = m.truncated === true
    e.state = 'ready'
    e.endedAt = now()
  }

  async function prepare(e: Entry, first: StatementJson) {
    let deadlineSignal: AbortSignal | null = null
    try {
      let j = first
      const deadline = e.startedAt + prepareDeadlineMs
      // ONE signal for the whole preparation, handed to every fetch (the poll and the reading of its body): a workspace that stops answering
      // is cut at the deadline, not only checked for it between polls
      deadlineSignal = AbortSignal.timeout(Math.max(1, deadline - now()))
      const signal = AbortSignal.any([e.ac.signal, deadlineSignal])
      for (;;) {
        const state = j.status?.state
        if (e.cancelled) return
        if (state === 'SUCCEEDED') return finishReady(e, j)
        if (state === 'FAILED' || state === 'CANCELED' || state === 'CLOSED') {
          e.state = 'failed'
          e.error = failure(j, 200).code
          e.endedAt = now()
          return
        }
        if (now() >= deadline) {
          // cancel FIRST: an export that reports `failed: timeout` has already had its statement cancelled
          await cancelStatement(e)
          e.state = 'failed'
          e.error = 'timeout'
          e.endedAt = now()
          return
        }
        await new Promise((r) => setTimeout(r, pollMs))
        if (e.cancelled) return
        const r = await ws(e.token, `/api/2.0/sql/statements/${encodeURIComponent(e.statementId)}`, {}, signal)
        const body = (await r.json().catch(() => ({}))) as StatementJson
        if (!r.ok) {
          e.state = 'failed'
          e.error = failure(body, r.status).code
          e.endedAt = now()
          return
        }
        j = body
      }
    } catch {
      if (!e.cancelled && e.state === 'running') {
        const late = deadlineSignal?.aborted === true
        if (late) await cancelStatement(e) // before the state flips: `failed: timeout` means the cancel went out
        if (e.cancelled || e.state !== 'running') return
        e.state = 'failed'
        e.error = late ? 'timeout' : 'failed'
        e.endedAt = now()
      }
    } finally {
      // the token is only needed while preparing and for a cancel; the file request brings its own
      if (e.state !== 'running') e.token = ''
    }
  }

  // starts that passed the cap check and are still waiting for the workspace: counted too, so two at once cannot both slip under it
  const starting = new Map<string, number>()
  const activeFor = (email: string) => [...registry.values()].filter((e) => e.email === email && (e.state === 'running' || e.streaming)).length + (starting.get(email) || 0)

  return {
    registry,

    async start({ email, token, ref, title, source }: { email: string; token: string; ref: GenieResultRef; title: string | null; source: ExportSource }): Promise<{ exportId: string }> {
      sweep()
      // not exportable, whoever asks: not a genie-one item, Genie's own statement did not SUCCEED (I5; also every ref stored before D30), or the text is not ONE select
      if (ref.kind !== 'genie-one' || ref.genieState !== 'SUCCEEDED' || !isSingleSelectStatement(ref.sql)) throw new GenieExportError('not_exportable', 409)
      const warehouse = String(env.SQL_WAREHOUSE_ID || '').trim()
      if (!warehouse || !hostOf(env)) throw new GenieExportError('no_warehouse', 503)
      if (activeFor(email) >= maxConcurrent) throw new GenieExportError('too_many', 429)

      const body = {
        warehouse_id: warehouse,
        statement: ref.sql,
        disposition: 'EXTERNAL_LINKS',
        format: 'CSV',
        wait_timeout: '10s',
        on_wait_timeout: 'CONTINUE',
        byte_limit: exportMaxBytes(env),
        query_tags: queryTagsFor(),
      }
      const startedAt = now() // the user's clock starts when she clicked, not when the warehouse answered
      starting.set(email, (starting.get(email) || 0) + 1)
      let r: globalThis.Response
      let j: StatementJson
      try {
        // bounded by the same deadline. If the workspace never answers we do not know the statement id, so there is nothing to cancel here:
        // the warehouse's own statement timeout ends it
        const startSignal = AbortSignal.timeout(prepareDeadlineMs)
        // D30 (I1, I2): the statement runs with a token the workspace limits to read-only SQL. If it cannot be had there is NO fallback to the caller's own
        // token for execution: nothing is sent. The restricted token makes this one request and is not kept (it is refused on status, chunks and cancel,
        // which the caller's own token does, and none of those executes SQL)
        let restricted: string
        try {
          restricted = await exchangeForRestrictedToken({ host: hostOf(env), token, timeoutMs: Math.min(exchangeTimeoutMs, prepareDeadlineMs), fetch: doFetch })
        } catch {
          throw new GenieExportError('readonly_unavailable', 503)
        }
        try {
          r = await ws(restricted, '/api/2.0/sql/statements', { method: 'POST', body: JSON.stringify(body) }, startSignal)
          j = (await r.json().catch(() => ({}))) as StatementJson
        } catch {
          throw startSignal.aborted ? new GenieExportError('timeout', 504) : new GenieExportError('failed', 502)
        }
      } finally {
        starting.set(email, (starting.get(email) || 1) - 1)
      }
      if (!r.ok) throw failure(j, r.status)
      const state = j.status?.state
      if (state === 'FAILED' || state === 'CANCELED' || state === 'CLOSED') throw failure(j, 200)

      const entry: Entry = {
        id: randomBytes(16).toString('hex'), email, token, kind: ref.kind, title, source, statementId: String(j.statement_id || ''),
        state: 'running', startedAt, expiresAt: startedAt + ttlMs, columns: ref.columns, totalChunks: 0, streaming: false, cancelled: false, ac: new AbortController(),
      }
      if (!entry.statementId) throw new GenieExportError('failed', 502)
      registry.set(entry.id, entry)
      void prepare(entry, j)
      return { exportId: entry.id }
    },

    get(email: string, id: string): Entry | null {
      sweep()
      const e = registry.get(id)
      return e && e.email === email ? e : null
    },

    /** Drops an export from the registry (its access was revoked); the caller cancels the statement first. */
    forget(e: Entry): void {
      e.ac.abort()
      registry.delete(e.id)
    },

    status(e: Entry) {
      return {
        state: e.state,
        elapsedMs: (e.endedAt ?? now()) - e.startedAt,
        ...(e.state === 'ready' ? { rows: e.rows, truncated: e.truncated === true, ...(e.bytes != null ? { bytes: e.bytes } : {}) } : {}),
        ...(e.state === 'failed' ? { error: e.error ?? 'failed' } : {}),
      }
    },

    async cancel(e: Entry, token: string): Promise<void> {
      e.cancelled = true
      e.ac.abort()
      if (e.state === 'running') {
        e.state = 'failed'
        e.error = 'cancelled'
        e.endedAt = now()
      }
      e.token = token
      await cancelStatement(e)
      e.token = ''
    },

    /** Streams the CSV of a ready export to `res`, chunk by chunk, with the caller's own token on the workspace and none on storage. */
    async pipeFile(e: Entry, token: string, res: Response): Promise<void> {
      if (e.state !== 'ready') throw new GenieExportError('not_ready', 409)
      if (e.streaming) throw new GenieExportError('busy', 409)
      e.streaming = true
      const started = now()
      const fileAc = new AbortController()
      const guard = new CsvGuard({ columns: e.columns, maxBytes: exportMaxBytes(env) })
      let outcome: ExportAuditEvent['outcome'] = 'completed'
      let gone = false
      // the first error the SOURCE (a storage body, the next chunk, the guard) raised: when it is set, a close of the response is the pipeline tearing it down,
      // not the person leaving, and the failure is logged below instead of being taken for a disconnect
      let streamErr: unknown = null
      const reported = new WeakSet<object>() // errors a named stage already logged: the catch below must not log them a second time
      guard.on('error', (err) => { streamErr ??= err })
      const onClose = () => {
        if (res.writableFinished) return
        if (streamErr == null) {
          gone = true
          outcome = 'aborted'
        }
        fileAc.abort()
        void ws(token, `/api/2.0/sql/statements/${encodeURIComponent(e.statementId)}/cancel`, { method: 'POST', body: '{}' }).catch(() => {})
      }
      res.on('close', onClose)
      try {
        const openChunk = async (i: number): Promise<globalThis.Response> => {
          for (let attempt = 0; ; attempt++) {
            let lr: globalThis.Response
            let lj: StatementJson
            try {
              lr = await ws(token, `/api/2.0/sql/statements/${encodeURIComponent(e.statementId)}/result/chunks/${i}`, {}, fileAc.signal)
              lj = (await lr.json().catch(() => ({}))) as StatementJson
            } catch (err) {
              if (gone) throw err
              // answered as before this logging existed (the route's 500); only the reason is new
              fileFailed('chunk_link_network', { status: 500, code: networkCode(err) })
              if (err && typeof err === 'object') reported.add(err)
              throw err
            }
            if (!lr.ok) {
              const f = failure(lj, lr.status)
              fileFailed('chunk_link', { status: f.status, upstream: lr.status, code: workspaceCode(lj.error_code) })
              throw f
            }
            const link = lj.external_links?.[0]
            let url: URL | null = null
            let upgraded = false
            let why = 'no_link'
            try {
              if (link?.external_link) {
                const u = new URL(String(link.external_link))
                if (u.protocol === 'https:' || (deps.allowInsecureLinks === true && u.protocol === 'http:')) url = u
                else if (u.protocol === 'http:') {
                  // a presigned link signs host, path and query, not the scheme: a known cloud-storage host is fetched over https instead; plain http is never fetched
                  const cls = storageHostClass(u.hostname, wsHostname)
                  if (cls === 'aws' || cls === 'azure' || cls === 'gcs' || cls === 'workspace') {
                    if (u.port !== '') why = 'scheme_http_port' // `:80` is already normalised away; any other port says this is not the storage endpoint we know
                    else { u.protocol = 'https:'; url = u; upgraded = true }
                  } else why = `scheme_http_host_${cls}`
                } else why = `scheme_${linkSchemeClass(String(link.external_link))}`
              }
            } catch {
              why = `malformed_${linkSchemeClass(String(link?.external_link ?? ''))}`
            }
            if (!url) throw fileFailed('link_invalid', { status: 502, upstream: lr.status, code: why })
            // only the link's own headers; an Authorization one is never forwarded, ours included
            const headers: Record<string, string> = {}
            for (const [k, v] of Object.entries(link?.http_headers || {})) if (typeof v === 'string' && k.toLowerCase() !== 'authorization') headers[k] = v
            let sr: globalThis.Response
            try {
              // a redirect is never followed: it could leave the host we classified, or drop to http
              sr = await doFetch(url, { headers, signal: fileAc.signal, redirect: 'manual' })
            } catch (err) {
              if (gone) throw err
              throw fileFailed('storage_network', { status: 502, code: upgraded ? `upgraded_https:${networkCode(err)}` : networkCode(err) })
            }
            if (sr.status >= 300 && sr.status < 400) {
              await sr.body?.cancel().catch(() => {})
              throw fileFailed('storage', { status: 502, upstream: sr.status, code: upgraded ? 'upgraded_https:redirect' : 'redirect' })
            }
            if (sr.status === 403 && attempt === 0) {
              await sr.body?.cancel().catch(() => {})
              continue // expired link: ask for a fresh one once
            }
            if (!sr.ok || !sr.body) throw fileFailed('storage', { status: 502, upstream: sr.status, ...(upgraded ? { code: 'upgraded_https' } : {}) })
            return sr
          }
        }

        // nothing is sent before the first chunk is in hand, so a refusal is still a clean HTTP error
        const firstResponse = e.totalChunks > 0 ? await openChunk(0) : null
        const source = (async function* () {
          if (!firstResponse) {
            yield Buffer.from(`${e.columns.map((c) => `"${c.name.replace(/"/g, '""')}"`).join(',')}\n`)
            return
          }
          for (let i = 0; i < e.totalChunks; i++) {
            const sr = i === 0 ? firstResponse : await openChunk(i)
            const it = Readable.fromWeb(sr.body as never)[Symbol.asyncIterator]()
            for (;;) {
              const timer = setTimeout(() => fileAc.abort(new Error('idle')), idleTimeoutMs)
              let next: IteratorResult<Buffer>
              try {
                next = await it.next()
              } catch (err) {
                streamErr ??= err
                throw err
              } finally {
                clearTimeout(timer)
              }
              if (next.done) break
              yield next.value
            }
          }
        })()

        res.status(200)
        res.setHeader('Content-Type', 'text/csv; charset=utf-8')
        res.setHeader('Content-Disposition', `attachment; filename="${exportFileName(e.title)}"`)
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('X-Content-Type-Options', 'nosniff')
        await pipeline(Readable.from(source), guard, res)
        e.bytes = guard.stats.bytes
        e.rows = guard.stats.rows
        if (guard.stats.truncated) e.truncated = true
      } catch (err) {
        const cause = streamErr ?? err
        outcome = gone ? 'aborted' : 'failed'
        // a failure the stages above did not name (the body of a response that broke, the guard): logged once, still a clean 502 before the first byte.
        // A peer that left (`gone`, no source error) is not a failure of ours
        const named = cause instanceof GenieExportError || (typeof cause === 'object' && cause !== null && reported.has(cause))
        const failed = !named && !gone
          ? fileFailed(res.headersSent ? 'stream_broken' : 'stream', { status: res.headersSent ? 200 : 502, code: networkCode(cause) })
          : null
        if (!res.headersSent) throw failed ?? err
        res.destroy()
      } finally {
        e.streaming = false
        res.off('close', onClose)
        audit({
          event: 'genie_full_export',
          actorHash: actorHash(e.email),
          kind: e.kind,
          outcome,
          rows: guard.stats.rows,
          bytes: guard.stats.bytes,
          truncated: e.truncated === true || guard.stats.truncated,
          durationMs: now() - started,
          statementHash: createHash('sha256').update(e.statementId).digest('hex').slice(0, 12),
        })
      }
    },
  }
}

export type ExportService = ReturnType<typeof createExportService>
