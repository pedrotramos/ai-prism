// Pins (F1): what a user keeps at hand. One generic per-viewer list over four kinds; the reference is a string because an agent is a catalog key
// ('studio:abc') and an artifact is a composite ('deck:45'). GET /api/pins, PUT and DELETE /api/pins/:kind/:ref.
import { z } from 'zod'

export const PIN_KINDS = ['chat', 'project', 'agent', 'artifact'] as const
export const pinKind = z.enum(PIN_KINDS)
export type PinKind = z.infer<typeof pinKind>

/** The most pins one user keeps per kind: a clean 409 `pin_limit` past it. */
export const MAX_PINS_PER_KIND = 50
export const MAX_PIN_REF = 128

/** The reference of one pin: printable, no whitespace or slash, 1..128 characters. */
export const pinRef = z.string().min(1).max(MAX_PIN_REF).regex(/^[A-Za-z0-9][A-Za-z0-9:._-]*$/)

export const pin = z.object({ kind: pinKind, ref: pinRef, pinnedAt: z.string() })
export type Pin = z.infer<typeof pin>

/** The route parameters of PUT and DELETE /api/pins/:kind/:ref. */
export const pinParams = z.object({ kind: pinKind, ref: pinRef })

/** GET /api/pins: the caller's pins, most recently pinned first; one the caller can no longer see is not listed. */
export const pinsResponse = z.object({ pins: z.array(pin) })
export type PinsResponse = z.infer<typeof pinsResponse>

/** PUT /api/pins/:kind/:ref answers with the stored pin (pinning twice is the same pin); DELETE answers { ok: true } whether or not it was pinned. */
export const putPinResponse = z.object({ pin })
export const deletePinResponse = z.object({ ok: z.literal(true) })
