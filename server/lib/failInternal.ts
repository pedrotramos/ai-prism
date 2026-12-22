import type { Response } from 'express'
import { logger } from '../log.ts'

/** The route catch-all answer: log `<what> failed` with the error, answer 500 { error: 'internal_error' }; nothing of the error reaches the client. */
export function failInternal(res: Response, e: unknown, what: string) {
  logger.warn(`${what} failed`, { err: e })
  res.status(500).json({ error: 'internal_error' })
}
