// fb-sidebar (feedback 7): a pin, chat or project that changes tells the user's OTHER tabs and devices through the same outbox as the run events
// (publishUserEvent, kind sidebar_changed, payload { scope } only). Producers are not touched one by one: a response hook watches the sidebar's mutation
// routes and, once one answered 2xx, publishes ONE event in its own short transaction. Best effort by design: a failed publish is logged and never
// changes the answer (the tabs still reload on focus). The tab that made the change also gets the frame; reloading a list it already has is harmless.
import type { Express, NextFunction, Request, Response } from 'express'
import { withTx } from '../db/pool.ts'
import { publishUserEventSafe, userEventCommitted } from '../db/userEvents.ts'
import type { SidebarScope } from '../../shared/contracts/userEvents.ts'
import { logger } from '../log.ts'

const RULES: { method: string; re: RegExp; scope: SidebarScope }[] = [
  { method: 'PUT', re: /^\/api\/pins\/[^/]+\/[^/]+$/, scope: 'pins' },
  { method: 'DELETE', re: /^\/api\/pins\/[^/]+\/[^/]+$/, scope: 'pins' },
  { method: 'PATCH', re: /^\/api\/sessions\/[^/]+$/, scope: 'sessions' }, // rename, settings
  { method: 'DELETE', re: /^\/api\/sessions\/[^/]+$/, scope: 'sessions' },
  { method: 'POST', re: /^\/api\/projects\/[^/]+\/sessions$/, scope: 'projects' }, // move a chat into a project
  { method: 'DELETE', re: /^\/api\/projects\/[^/]+\/sessions\/[^/]+$/, scope: 'projects' },
  { method: 'POST', re: /^\/api\/projects$/, scope: 'projects' },
  { method: 'PATCH', re: /^\/api\/projects\/[^/]+$/, scope: 'projects' },
  { method: 'DELETE', re: /^\/api\/projects\/[^/]+$/, scope: 'projects' },
]

/** Which sidebar list a request changes (null: none). Pure, so the table is testable without a server. */
export function sidebarScopeOf(method: string, path: string): SidebarScope | null {
  const m = method.toUpperCase()
  return RULES.find((r) => r.method === m && r.re.test(path))?.scope ?? null
}

export type PublishSidebar = (email: string, token: string, scope: SidebarScope) => Promise<void>

const defaultPublish: PublishSidebar = async (email, token, scope) => {
  const ok = (await withTx(email, token, (c) => publishUserEventSafe(c, email, { kind: 'sidebar_changed', payload: { scope } }))) as boolean
  if (ok) userEventCommitted(email)
}

export function installSidebarEvents(app: Express, publish: PublishSidebar = defaultPublish): void {
  if (process.env.EVENTS_PUSH === '0') return
  app.use(function sidebarEventsMiddleware(req: Request, res: Response, next: NextFunction) {
    const scope = sidebarScopeOf(req.method, req.path)
    if (scope) {
      res.on('finish', () => {
        const who = req as Request & { email?: string; token?: string }
        if (res.statusCode < 200 || res.statusCode >= 300 || !who.email) return
        publish(who.email, who.token ?? '', scope).catch((err) => logger.warn('sidebar event not published', { err, scope }))
      })
    }
    next()
  })
}
