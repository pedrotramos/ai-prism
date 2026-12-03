// Full Genie result export (item 34): POST start, GET status, GET file (streamed CSV), DELETE cancel. The logic lives in
// server/genieExport.ts; this file is the HTTP shell and the access decision.
//
// Access (D23/D24): the creator of a personal chat, or a member of the project of a project chat, each with HER OWN token (the statement
// never runs as somebody else). Anyone else, a missing call or a call with no refs: 404, indistinguishable. An export id belongs to
// whoever started it. `GENIE_FULL_EXPORT=off` is the kill switch (404, as if the feature did not exist).
import express from 'express'
import type { Express, RequestHandler, Request, Response } from 'express'

import { authed } from './authed.ts'
import { auth } from '../middleware/auth.ts'
import { ensureReady } from '../middleware/ensureReady.ts'
import { getExportableToolCall } from '../db/genieExport.ts'
import type { ExportableToolCall } from '../db/genieExport.ts'
import { createExportService, GenieExportError } from '../genieExport.ts'
import type { ExportServiceDeps } from '../genieExport.ts'
import { logger } from '../log.ts'

export interface GenieExportRouteDeps extends ExportServiceDeps {
  auth?: RequestHandler
  /** the stored refs of one tool call, if the caller may export it (the access rule lives in the query) */
  loadCall?: (email: string, token: string, sessionId: string, messageId: string, callId: string) => Promise<ExportableToolCall | null>
}

const ID_RE = /^\d{1,18}$/
const notFound = (res: Response) => res.status(404).json({ error: 'not_found' })

export default function registerGenieExportRoutes(app: Express, deps: GenieExportRouteDeps = {}) {
  const env = deps.env ?? process.env
  const service = createExportService({ ...deps, env })
  const authMw: RequestHandler = deps.auth ?? auth
  const loadCall =
    deps.loadCall ??
    (async (email: string, token: string, sessionId: string, messageId: string, callId: string) => {
      await ensureReady({ email, token })
      return getExportableToolCall(email, token, sessionId, messageId, callId)
    })
  const enabled = () => String(env.GENIE_FULL_EXPORT || '').trim().toLowerCase() !== 'off'
  const refuse = (res: Response, e: unknown) => {
    if (e instanceof GenieExportError) return res.status(e.status).json({ error: e.code })
    logger.error('genie_full_export_failed', { error: (e as Error)?.message })
    return res.status(500).json({ error: 'failed' })
  }

  app.post('/api/sessions/:id/messages/:messageId/tool-calls/:callId/full-export', authMw, express.json({ limit: '4kb' }), async (req: Request, res: Response) => {
    try {
      if (!enabled()) return notFound(res)
      const { id, messageId, callId } = req.params as Record<string, string>
      if (!ID_RE.test(id!) || !ID_RE.test(messageId!) || !callId || callId.length > 200) return notFound(res)
      const item = (req.body as { item?: unknown } | undefined)?.item
      if (!Number.isInteger(item) || (item as number) < 0) return res.status(400).json({ error: 'bad_item' })
      const { email, token } = authed(req)
      const call = await loadCall(email, token, id!, messageId!, callId)
      if (!call) return notFound(res)
      if (!call.refs.items.length) return res.status(409).json({ error: 'not_exportable' })
      const ref = call.refs.items[item as number]
      if (!ref) return notFound(res)
      const { exportId } = await service.start({ email, token, ref, title: call.title })
      return res.status(202).json({ exportId })
    } catch (e) {
      return refuse(res, e)
    }
  })

  app.get('/api/full-exports/:exportId', authMw, (req: Request, res: Response) => {
    if (!enabled()) return notFound(res)
    const e = service.get(authed(req).email, String(req.params.exportId))
    if (!e) return notFound(res)
    res.setHeader('Cache-Control', 'no-store')
    return res.json(service.status(e))
  })

  app.get('/api/full-exports/:exportId/file', authMw, async (req: Request, res: Response) => {
    try {
      if (!enabled()) return notFound(res)
      const { email, token } = authed(req)
      const e = service.get(email, String(req.params.exportId))
      if (!e) return notFound(res)
      await service.pipeFile(e, token, res)
    } catch (e) {
      if (res.headersSent) return res.destroy()
      return refuse(res, e)
    }
  })

  app.delete('/api/full-exports/:exportId', authMw, async (req: Request, res: Response) => {
    try {
      if (!enabled()) return notFound(res)
      const { email, token } = authed(req)
      const e = service.get(email, String(req.params.exportId))
      if (!e) return notFound(res)
      await service.cancel(e, token)
      return res.status(204).end()
    } catch (e) {
      return refuse(res, e)
    }
  })

  return service
}
