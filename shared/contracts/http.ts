// The error body every route answers with: `error` is the message (or code), `code` the stable machine code when there is one.
import { z } from 'zod'

/** One validation issue: where (dotted path) and which rule (zod issue code). Never the submitted value. */
export const issue = z.object({ path: z.string(), code: z.string() })

export const errorBody = z.object({ error: z.string(), code: z.string().optional(), issues: z.array(issue).optional() }).passthrough()
export type ErrorBody = z.infer<typeof errorBody>
