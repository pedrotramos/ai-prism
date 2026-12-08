// Live build, server side (design-slides §4.5): turns the growing raw text of ONE slide call
// into append-only `deck_slide_delta` chunks.
//
//  - The text is cleaned like the finished slide (stray fences dropped, everything before the
//    first <section> dropped, nothing after </section>).
//  - It is cut at a boundary the browser can paint: never inside a half tag, a half entity or
//    an unclosed <style> (a stylesheet applies when it closes).
//  - The cut text goes through the SAME sanitizer as the finished slide (sanitizeDeckSlideHtml),
//    so a partial frame never carries anything the final slide would lose: scripts, handlers,
//    remote images, javascript: URLs. The client renders what it is sent, nothing more.
//  - The sanitizer closes open tags itself; a marker at the cut tells where the real text ends,
//    so the chunk never includes those synthetic closers and the next chunk can extend it.
//  - Coalesced: at most one delta per `minIntervalMs` (default 100 ms = 10 events/s per slide).
//    The first one goes out at the first chunk that arrives after the interval since the call
//    started, which with a real model is the first token; the tail goes out on flush().
//  - Append-only keeps turn_events at about the final HTML size. In the rare case the sanitizer's
//    output for a longer input is not an extension of what was sent, one `reset` delta replaces
//    the client's copy.
import { sanitizeDeckSlideHtml } from './sanitizeDsHtml.ts'

export interface SlideDelta {
  chunk: string
  reset?: boolean
}
export interface SlideStreamerOptions {
  onDelta: (d: SlideDelta) => void
  now?: () => number
  minIntervalMs?: number
  /** Past this many characters of slide the stream stops; the finished slide corrects the view. */
  maxChars?: number
  /** Test seam; defaults to the finished slide's sanitizer in its partial (no memo, no egress log) mode. */
  sanitize?: (html: string) => string
}

export const SLIDE_DELTA_MIN_INTERVAL_MS = 100
const MAX_STREAM_CHARS = 60_000
// text that cannot occur in a model's slide and survives the sanitizer unchanged
const CUT = '~prism-cut-7f3a~'

/** The slide text so far, cleaned and cut at a paintable boundary ('' while there is nothing to paint). */
export function paintablePrefix(raw: string): string {
  let s = String(raw || '').replace(/```[a-z]*\n?/gi, '')
  s = s.replace(/`{1,2}$/, '') // a fence still being written
  const open = s.search(/<section\b/i)
  if (open < 0) return ''
  s = s.slice(open)
  const close = s.toLowerCase().lastIndexOf('</section>')
  if (close >= 0) return s.slice(0, close + '</section>'.length)
  const lt = s.lastIndexOf('<')
  if (lt >= 0 && s.indexOf('>', lt) < 0) s = s.slice(0, lt) // a half tag
  const style = s.search(/<style\b[^>]*>(?![\s\S]*<\/style)/i)
  if (style >= 0) s = s.slice(0, style) // an unclosed stylesheet
  return s.replace(/&#?[a-z0-9]{0,10}$/i, '') // a half entity
}

export function createSlideStreamer({ onDelta, now = Date.now, minIntervalMs = SLIDE_DELTA_MIN_INTERVAL_MS, maxChars = MAX_STREAM_CHARS, sanitize = (h) => sanitizeDeckSlideHtml(h, { partial: true }) }: SlideStreamerOptions) {
  let raw = ''
  let sent = ''
  let lastEmit = now()
  let pendingSince = -1
  let stopped = false

  function emit() {
    pendingSince = -1
    lastEmit = now()
    const cut = paintablePrefix(raw)
    if (!cut) return
    if (cut.length > maxChars) {
      stopped = true
      return
    }
    const out = sanitize(cut + CUT)
    const at = out.indexOf(CUT)
    if (at < 0) return
    const clean = out.slice(0, at)
    if (clean === sent) return
    if (clean.startsWith(sent)) onDelta({ chunk: clean.slice(sent.length) })
    else onDelta({ chunk: clean, reset: true })
    sent = clean
  }

  return {
    /** `text` is the whole slide text so far (not a fragment). */
    push(text: string) {
      if (stopped) return
      raw = text
      if (pendingSince < 0) pendingSince = now()
      if (now() - lastEmit >= minIntervalMs) emit()
    },
    /** Sends whatever is still held back. */
    flush() {
      if (stopped || pendingSince < 0) return
      emit()
    },
  }
}
