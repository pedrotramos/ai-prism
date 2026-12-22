import type { Request } from 'express'

/** One cookie of the request by exact name (trimmed, capped at 256 chars); '' when absent. */
export function cookieOf(req: Request, name: string): string {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim().slice(0, 256)
  }
  return ''
}
