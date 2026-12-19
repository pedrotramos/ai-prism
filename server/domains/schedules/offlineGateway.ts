// The offline gateway self-check (sched-g-t4, design-schedules-jobs.md §15.19.1): does the AI Gateway MCP accept the OFFLINE grant (the `ai-gateway` scope)? T0 proved
// it live (Q-r); this keeps the proof honest in production. After a mint, `tools/list` on Genie One with that token: 200 = ok; 401/403 = denied (Genie One, web
// search and every MCP service are then withheld from scheduled turns: shared/schedulesOffline.ts); anything else is not a verdict. A verdict is cached for 24 h and is
// about the DEPLOYMENT, never a user. The token goes only in the Authorization header, and nothing it could appear in is logged.
import { workspaceHost } from '../../authz.ts'
import { logger } from '../../log.ts'
import { OFFLINE_GENIE_ONE_SERVICE } from '../../../shared/schedulesOffline.ts'
import type { OfflineGatewayStatus } from '../../../shared/schedulesOffline.ts'

export const GATEWAY_CHECK_TTL_MS = 24 * 3600_000
const TIMEOUT_MS = 10_000
type Logger = { info(msg: string, f?: Record<string, unknown>): unknown; warn(msg: string, f?: Record<string, unknown>): unknown }

export interface OfflineGateway {
  /** the last verdict (`unknown` until one is had) */
  status(): OfflineGatewayStatus
  /** asks, unless a verdict younger than 24 h is cached; resolves with the status and never rejects */
  check(token: string): Promise<OfflineGatewayStatus>
}

export function createOfflineGateway(o: { host?: () => string | null; fetchImpl?: typeof fetch; now?: () => number; log?: Logger } = {}): OfflineGateway {
  const host = o.host ?? (() => workspaceHost())
  const doFetch = o.fetchImpl ?? fetch
  const now = o.now ?? (() => Date.now())
  const log = o.log ?? logger
  let status: OfflineGatewayStatus = 'unknown'
  let decidedAt = Number.NEGATIVE_INFINITY
  let inflight: Promise<OfflineGatewayStatus> | null = null

  async function ask(token: string): Promise<OfflineGatewayStatus> {
    const h = host()
    if (!h || !token) return status
    try {
      const r = await doFetch(`${h}/ai-gateway/mcp-services/${OFFLINE_GENIE_ONE_SERVICE}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      await r.body?.cancel().catch(() => {})
      const next: OfflineGatewayStatus | null = r.status === 200 ? 'ok' : r.status === 401 || r.status === 403 ? 'denied' : null
      if (next === null) {
        log.warn('offline gateway check: no verdict', { code: 'gateway_check_inconclusive' })
        return status
      }
      if (next !== status) log.info('offline gateway check', { code: next === 'ok' ? 'gateway_offline_ok' : 'gateway_offline_denied' })
      status = next
      decidedAt = now()
    } catch {
      // never the message: it could carry what was sent
      log.warn('offline gateway check: the call failed', { code: 'gateway_check_failed' })
    }
    return status
  }

  return {
    status: () => status,
    check(token) {
      if (now() - decidedAt < GATEWAY_CHECK_TTL_MS) return Promise.resolve(status)
      return (inflight ??= ask(token).finally(() => void (inflight = null)))
    }
  }
}

let shared: OfflineGateway | null = null
let forced: OfflineGatewayStatus | null = null
export const sharedOfflineGateway = (): OfflineGateway => (shared ??= createOfflineGateway())
/** what a scheduled turn consults: the verdict of the self-check */
export const offlineGatewayStatus = (): OfflineGatewayStatus => forced ?? sharedOfflineGateway().status()
/** tests only */
export function setOfflineGatewayStatusForTest(s: OfflineGatewayStatus | null): void {
  forced = s === 'unknown' ? null : s
}
