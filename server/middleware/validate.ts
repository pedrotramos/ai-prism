// validateBody(schema): parse req.body with a zod schema before the handler runs. Invalid -> 400
//   { error: 'invalid_body', code: 'invalid_body', issues: [{ path, code }] }
// and NEVER the submitted values (no `message`, no `received`, no `input`): a body can carry a secret, and the reply is logged and cached by proxies.
// Valid -> req.body is replaced by the parsed value (unknown keys follow the schema's own policy).
import type { Request, Response, NextFunction, RequestHandler } from 'express'
import type { z } from 'zod'

export function validateBody<T>(schema: z.ZodType<T>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const r = schema.safeParse(req.body)
    if (r.success) {
      req.body = r.data
      next()
      return
    }
    res.status(400).json({
      error: 'invalid_body',
      code: 'invalid_body',
      issues: r.error.issues.map((i) => ({ path: i.path.map(String).join('.'), code: i.code })),
    })
  }
}
