// Pure helpers of the live build (design-slides §4.5): what the client keeps per slide while it is
// being written, and which slide the studio follows. No DOM here, so node can test it.

/** Partial slide HTML by slide index, as the server's `deck_slide_delta` events built it. */
export type LiveSlides = Record<number, string>

/** `chunk` appends to the slide's partial HTML; `reset` replaces it (the server's sanitizer rewrote what was sent). */
export function applySlideDelta(live: LiveSlides | undefined, d: { index: number; chunk: string; reset?: boolean }): LiveSlides {
  const prev = live || {}
  return { ...prev, [d.index]: d.reset ? d.chunk : (prev[d.index] || '') + d.chunk }
}

/** The server already cuts at a tag boundary; this keeps a frame safe if a chunk ever ends inside one. */
export function trimIncompleteTag(html: string): string {
  const lt = html.lastIndexOf('<')
  return lt >= 0 && html.indexOf('>', lt) < 0 ? html.slice(0, lt) : html
}

/**
 * The slide the studio shows while the deck builds: the lowest-index slide that is still being written,
 * until the user navigates; after that the current one, always (no focus stealing).
 */
export function followIndex({ slides, live, userNavigated, current }: { slides: ArrayLike<unknown>; live: LiveSlides | undefined; userNavigated: boolean; current: number }): number {
  if (userNavigated || !live) return current
  const building = Object.keys(live)
    .map(Number)
    .filter((i) => !slides[i])
    .sort((a, b) => a - b)
  return building.length ? building[0]! : current
}

/** The nonce a `ready` message from the live frame carries, or null for any other message. */
export function readyNonceOf(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const m = data as { prismLive?: unknown; nonce?: unknown }
  return m.prismLive === 'ready' && typeof m.nonce === 'string' ? m.nonce : null
}

/**
 * The frame can take paints only once the document it is showing now has said so. A template that arrives mid-build
 * swaps the document; a `ready` from the one it replaced (or one that landed before the page could listen) must not
 * count, and the new document's own `ready` always does.
 */
export function isLiveReady(readyNonce: string | null, docNonce: string): boolean {
  return readyNonce !== null && readyNonce === docNonce
}
